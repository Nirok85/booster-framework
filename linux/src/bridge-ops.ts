import { isIP } from 'node:net';
import { ContextKind } from '../../src/api/api-types';
import { ALLOWED_HOST_RE } from '../../src/testing/plugin-meta';
import type { CliConfig } from './config';
import type { ConfigStore } from './crypto-store';
import type { Logger } from './logger';
import type { ResolvedBundles, ResolvedPlugin } from './manifest';
import type { SecretRegistry, TokenIdentity } from './secrets';
import type { StoreCountryCache } from './store-country';
import type { CdpClient } from './cdp-client';
import { validateWebSocketDebuggerUrl, type CdpTargetInfo } from './targets';
import { setNativeX11WindowTitle, type WindowGeometry } from './x11-title';

export const MAX_BRIDGE_ENVELOPE_BYTES = 64 * 1024;
export const MAX_BUS_PAYLOAD_BYTES = 16 * 1024;
export const MAX_NET_RESPONSE_BYTES = 2 * 1024 * 1024;
export const TOPIC_RE = /^[a-z][a-z0-9.\-]{0,63}$/;
const NOTIFY_WINDOW_MS = 1000;
const MAX_NOTIFY_PER_WINDOW = 60;

const RESERVED_CALLER_HEADERS = new Set(['host', 'user-agent', 'connection', 'content-length']);

export interface SessionRef {
  sessionId: string;
  targetId: string;
  kind: string;
  client: CdpClient;
  lastUrl?: string;
  docGeneration?: number;
  primaryContextId?: number;
  isContextAlive?: (executionContextId: number) => boolean;
}

export interface BridgeRouterDeps {
  cfg: CliConfig;
  logger: Logger;
  setupId: string;
  injectorVersion: string;
  getFrameworkVersion: () => string;
  configStore: ConfigStore;
  storeCountries: StoreCountryCache;
  secrets: SecretRegistry;
  getBundles: () => ResolvedBundles;
  getCdpPort: () => number;
  getSessions: () => Iterable<SessionRef>;
  onSteamIdObserved?: (steamId: string) => void;
  fetchImpl?: typeof fetch;
  listTargetsImpl?: () => Promise<CdpTargetInfo[]>;
  injectTitleOverrideImpl?: (url: string, title: string, priorTargetIds: string[]) => Promise<void>;
  setNativeTitleImpl?: (title: string, geometry: WindowGeometry) => boolean | Promise<boolean>;
}

export function buildBoosterHeadersList(
  injectorVersion: string,
  frameworkVersion: string,
  bundles: ResolvedBundles,
  setupId: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'x-booster': 'true',
    'x-booster-injector': injectorVersion,
    'x-booster-framework': frameworkVersion,
    'x-booster-uuid': setupId,
  };
  const pairs = bundles.plugins
    .map((p) => p.meta)
    .filter((m) => m.id && m.version && !/[\r\n]/.test(m.id) && !/[\r\n]/.test(m.version))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((m) => `${m.id}@${m.version}`);
  if (pairs.length > 0) {
    headers['x-booster-plugins'] = pairs.join(';');
  }
  return headers;
}

function callerHasCapability(identity: TokenIdentity, cap: string): boolean {
  if (identity.kind === 'framework') return true;
  return identity.plugin.meta.grantedCapabilities.includes(cap as never);
}

function callerAllowsHost(identity: TokenIdentity, hostname: string): boolean {
  if (identity.kind === 'framework') return true;
  const allowed = identity.plugin.meta.allowedHosts ?? [];
  return allowed.includes(hostname.toLowerCase());
}

function matchesUrlPatterns(patterns: readonly string[], url: string): boolean {
  if (patterns.length === 0) return true;
  for (const pat of patterns) {
    try {
      if (new RegExp(pat).test(url)) return true;
    } catch { /* skip broken pattern */ }
  }
  return false;
}

function resolveAuthoritativePlugin(
  bundles: ResolvedBundles,
  identity: Extract<TokenIdentity, { kind: 'plugin' }>,
  session: SessionRef,
): ResolvedPlugin {
  if (bundles.disabled) {
    throw new Error('booster is disabled by manifest');
  }
  const live = bundles.plugins.find((p) => p.meta.id === identity.plugin.meta.id);
  if (!live) {
    throw new Error('plugin_id not in current manifest');
  }
  const disabledSet = new Set(bundles.userDisabledPlugins);
  if (disabledSet.has(live.meta.id) && !live.required) {
    throw new Error(`plugin '${live.meta.id}' disabled by user`);
  }
  if (!live.meta.contextKinds.includes(session.kind as ContextKind)) {
    throw new Error(`plugin '${live.meta.id}' not permitted in context '${session.kind}'`);
  }
  if (session.kind === ContextKind.Web && session.lastUrl !== undefined) {
    if (!matchesUrlPatterns(live.meta.urlPatterns, session.lastUrl)) {
      throw new Error(`plugin '${live.meta.id}' urlPatterns mismatch`);
    }
  }
  return live;
}

function safeJsonDataExpr(payload: unknown): string {
  const json = JSON.stringify(payload === undefined ? null : payload);
  return `JSON.parse(${JSON.stringify(json)})`;
}

export class BridgeRouter {
  private readonly notifyWindows = new Map<string, number[]>();

  constructor(private readonly deps: BridgeRouterDeps) {}

  private async resolveCall(
    session: SessionRef,
    requestId: number,
    payload: { ok: boolean; result?: unknown; error?: string },
    executionContextId?: number,
    docGenAtStart?: number,
  ): Promise<void> {
    if (!session.client.isOpen()) return;
    if (docGenAtStart !== undefined && session.docGeneration !== docGenAtStart) return;
    if (executionContextId !== undefined && session.isContextAlive && !session.isContextAlive(executionContextId)) {
      return;
    }
    const expr = `window[${JSON.stringify(this.deps.secrets.launch.resolverName)}]?.(${JSON.stringify(requestId)}, ${safeJsonDataExpr(payload)})`;
    try {
      await session.client.evaluate(expr, {
        awaitPromise: false,
        returnByValue: false,
        timeoutMs: 3000,
        ...(executionContextId !== undefined ? { contextId: executionContextId } : {}),
      });
    } catch { /* target closed */ }
  }

  async handleRawEnvelope(
    session: SessionRef,
    rawPayload: string,
    executionContextId?: number,
  ): Promise<void> {
    if (Buffer.byteLength(rawPayload, 'utf8') > MAX_BRIDGE_ENVELOPE_BYTES) {
      this.deps.logger.warn('bridge', 'envelope exceeds 64KB cap — dropped');
      return;
    }

    const docGenAtStart = session.docGeneration;
    if (executionContextId !== undefined && session.isContextAlive && !session.isContextAlive(executionContextId)) {
      return;
    }

    let env: Record<string, unknown>;
    try {
      env = JSON.parse(rawPayload) as Record<string, unknown>;
    } catch {
      this.deps.logger.warn('bridge', 'malformed JSON envelope');
      return;
    }
    if (!env || typeof env !== 'object' || Array.isArray(env)) return;

    const op = typeof env['op'] === 'string' ? env['op'] : '';
    const kind = typeof env['kind'] === 'string' ? env['kind'] : 'call';
    const args = (env['args'] && typeof env['args'] === 'object' && !Array.isArray(env['args']))
      ? (env['args'] as Record<string, unknown>)
      : {};
    const requestId = typeof env['requestId'] === 'number' ? env['requestId'] : undefined;

    const identity = this.deps.secrets.authenticate(env['token']);

    if (kind === 'notify') {
      this.handleNotify(op, identity, session, args);
      return;
    }

    if (requestId === undefined) return;

    if (!identity) {
      await this.resolveCall(
        session,
        requestId,
        { ok: false, error: 'unauthorized bridge token' },
        executionContextId,
        docGenAtStart,
      );
      return;
    }

    try {
      const result = await this.dispatchCall(session, identity, op, args);
      await this.resolveCall(session, requestId, { ok: true, result }, executionContextId, docGenAtStart);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.resolveCall(session, requestId, { ok: false, error: message }, executionContextId, docGenAtStart);
    }
  }

  private allowNotify(scope: string): boolean {
    const now = Date.now();
    const cutoff = now - NOTIFY_WINDOW_MS;
    const prev = this.notifyWindows.get(scope) ?? [];
    const recent = prev.filter((t) => t >= cutoff);
    if (recent.length >= MAX_NOTIFY_PER_WINDOW) {
      this.notifyWindows.set(scope, recent);
      return false;
    }
    recent.push(now);
    this.notifyWindows.set(scope, recent);
    return true;
  }

  private handleNotify(
    op: string,
    identity: TokenIdentity | null,
    session: SessionRef,
    args: Record<string, unknown>,
  ): void {
    if (op !== 'log') return;
    // Drop unauthenticated notify frames to prevent log forging.
    if (!identity) return;
    let scope = 'framework';
    if (identity.kind === 'plugin') {
      try {
        const live = resolveAuthoritativePlugin(this.deps.getBundles(), identity, session);
        scope = `plugin:${live.meta.id}`;
      } catch {
        return;
      }
    }
    if (!this.allowNotify(scope)) return;
    const levelRaw = typeof args['level'] === 'string' ? args['level'] : 'info';
    const level = (levelRaw === 'debug' || levelRaw === 'info' || levelRaw === 'warn' || levelRaw === 'error')
      ? levelRaw
      : 'info';
    const rawMsg = typeof args['msg'] === 'string' ? args['msg'] : '';
    const msg = rawMsg.length > 4096 ? `${rawMsg.slice(0, 4096)}…` : rawMsg;
    const meta = (args['meta'] && typeof args['meta'] === 'object' && !Array.isArray(args['meta']))
      ? (args['meta'] as Record<string, unknown>)
      : undefined;
    this.deps.logger.write(level, scope, msg, meta);
  }

  private async dispatchCall(
    session: SessionRef,
    identity: TokenIdentity,
    op: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const livePlugin =
      identity.kind === 'plugin'
        ? resolveAuthoritativePlugin(this.deps.getBundles(), identity, session)
        : null;
    const effectiveIdentity: TokenIdentity =
      livePlugin ? { kind: 'plugin', plugin: livePlugin } : identity;

    switch (op) {
      case 'get_setup_id':
        return { setupId: this.deps.setupId };

      case 'logUserData': {
        if (effectiveIdentity.kind !== 'framework') {
          throw new Error('logUserData requires framework identity');
        }
        const country = typeof args['country'] === 'string' && args['country'] ? args['country'] : '(none)';
        const currency = typeof args['currency'] === 'string' && args['currency'] ? args['currency'] : '(none)';
        this.deps.logger.info(
          'booster-user',
          `setupId=${this.deps.setupId} region=${country} currency=${currency}`,
        );
        return { ok: true };
      }

      case 'config_read': {
        if (!callerHasCapability(effectiveIdentity, 'configs')) {
          throw new Error('capability configs not granted');
        }
        if (effectiveIdentity.kind !== 'plugin') {
          throw new Error('config_read requires plugin identity');
        }
        const name = typeof args['name'] === 'string' ? args['name'] : '';
        const data = this.deps.configStore.read(effectiveIdentity.plugin.meta.id, name);
        return { data };
      }

      case 'config_write': {
        if (!callerHasCapability(effectiveIdentity, 'configs')) {
          throw new Error('capability configs not granted');
        }
        if (effectiveIdentity.kind !== 'plugin') {
          throw new Error('config_write requires plugin identity');
        }
        const name = typeof args['name'] === 'string' ? args['name'] : '';
        this.deps.configStore.write(effectiveIdentity.plugin.meta.id, name, args['data']);
        return { ok: true };
      }

      case 'get_store_country': {
        if (!callerHasCapability(effectiveIdentity, 'steam')) {
          throw new Error('capability steam not granted');
        }
        const steamId = typeof args['steamId'] === 'string' ? args['steamId'] : '';
        if (steamId) this.deps.onSteamIdObserved?.(steamId);
        return { country: this.deps.storeCountries.get(steamId) };
      }

      case 'set_store_country': {
        if (effectiveIdentity.kind !== 'framework') {
          throw new Error('set_store_country requires framework identity');
        }
        const steamId = typeof args['steamId'] === 'string' ? args['steamId'] : '';
        const country = typeof args['country'] === 'string' ? args['country'] : '';
        if (steamId) this.deps.onSteamIdObserved?.(steamId);
        const ok = this.deps.storeCountries.set(steamId, country);
        return { ok };
      }

      case 'net_fetch': {
        if (!callerHasCapability(effectiveIdentity, 'net')) {
          throw new Error('capability net not granted');
        }
        return await this.handleNetFetch(effectiveIdentity, args);
      }

      case 'bus.publish': {
        if (!callerHasCapability(effectiveIdentity, 'bus')) {
          throw new Error('capability bus not granted');
        }
        return await this.handleBusPublish(session, effectiveIdentity, args);
      }

      case 'listPageTargetIds': {
        if (effectiveIdentity.kind !== 'framework') {
          throw new Error('listPageTargetIds requires framework identity');
        }
        const targets = await this.listTargets();
        const targetIds = targets.filter((t) => t.type === 'page' || t.type === 'webview').map((t) => t.id);
        return { targetIds };
      }

      case 'injectTabTitleOverride': {
        if (effectiveIdentity.kind !== 'framework') {
          throw new Error('injectTabTitleOverride requires framework identity');
        }
        const url = typeof args['url'] === 'string' ? args['url'] : '';
        const title = typeof args['title'] === 'string' ? args['title'] : '';
        const priorTargetIds = Array.isArray(args['priorTargetIds'])
          ? args['priorTargetIds'].filter((x): x is string => typeof x === 'string')
          : [];
        if (url && title) {
          await this.injectTabTitleOverride(url, title, priorTargetIds);
        }
        return { ok: true };
      }

      case 'setNativeWindowTitle': {
        if (effectiveIdentity.kind !== 'framework') {
          throw new Error('setNativeWindowTitle requires framework identity');
        }
        const title = typeof args['title'] === 'string' ? args['title'] : '';
        const g = args['geometry'] as WindowGeometry | undefined;
        if (!title || title.length > 200) throw new Error('invalid title');
        if (!g || typeof g.w !== 'number' || typeof g.h !== 'number' || g.w <= 0 || g.h <= 0) {
          throw new Error('invalid geometry');
        }
        const fn = this.deps.setNativeTitleImpl ?? setNativeX11WindowTitle;
        const ok = await fn(title, g);
        return { ok };
      }

      default:
        throw new Error(`unknown bridge op: ${op}`);
    }
  }

  private async handleNetFetch(identity: TokenIdentity, args: Record<string, unknown>): Promise<unknown> {
    const rawUrl = typeof args['url'] === 'string' ? args['url'] : '';
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('net_fetch: invalid url');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('net_fetch: only https:// allowed');
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new Error('net_fetch: userinfo not allowed');
    }
    if (parsed.port !== '' && parsed.port !== '443') {
      throw new Error(`net_fetch: non-default HTTPS port not allowed (${parsed.port})`);
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname || isIP(hostname) !== 0 || !ALLOWED_HOST_RE.test(hostname)) {
      throw new Error(`net_fetch: invalid target hostname (${parsed.hostname})`);
    }
    if (!callerAllowsHost(identity, hostname)) {
      throw new Error(`net_fetch: host not allowed: ${parsed.hostname}`);
    }

    const method = typeof args['method'] === 'string' ? args['method'].toUpperCase() : 'GET';
    if (method !== 'GET' && method !== 'POST') {
      throw new Error(`net_fetch: unsupported method ${method}`);
    }

    const rawTimeout = typeof args['timeoutMs'] === 'number' && Number.isFinite(args['timeoutMs'])
      ? args['timeoutMs']
      : 9000;
    const timeoutMs = Math.max(100, Math.min(9000, Math.floor(rawTimeout)));

    const headers = Object.create(null) as Record<string, string>;
    if (args['headers'] && typeof args['headers'] === 'object' && !Array.isArray(args['headers'])) {
      for (const [k, v] of Object.entries(args['headers'] as Record<string, unknown>)) {
        if (typeof v !== 'string') continue;
        if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) continue;
        const lower = k.toLowerCase();
        if (lower === '__proto__' || lower === 'constructor' || lower === 'prototype') continue;
        if (RESERVED_CALLER_HEADERS.has(lower) || lower.startsWith('x-booster')) continue;
        Object.defineProperty(headers, k, { value: v, enumerable: true, writable: true, configurable: true });
      }
    }

    const identityHeaders = buildBoosterHeadersList(
      this.deps.injectorVersion,
      this.deps.getFrameworkVersion(),
      this.deps.getBundles(),
      this.deps.setupId,
    );
    Object.assign(headers, identityHeaders);

    const body = method === 'POST' && typeof args['body'] === 'string' ? args['body'] : undefined;
    const fetchFn = this.deps.fetchImpl ?? fetch;

    const res = await fetchFn(parsed.toString(), {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const clHeader = res.headers.get('content-length');
    if (clHeader !== null) {
      const clNum = Number(clHeader);
      if (Number.isFinite(clNum) && clNum > MAX_NET_RESPONSE_BYTES) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`net_fetch: Content-Length too large (${clNum} > ${MAX_NET_RESPONSE_BYTES})`);
      }
    }

    const buf = await this.readResponseWithLimit(res, MAX_NET_RESPONSE_BYTES, timeoutMs);
    const respHeaders = Object.create(null) as Record<string, string>;
    res.headers.forEach((val, key) => {
      const lk = key.toLowerCase();
      if (lk === '__proto__' || lk === 'constructor' || lk === 'prototype') return;
      Object.defineProperty(respHeaders, lk, { value: val, enumerable: true, writable: true, configurable: true });
    });
    return {
      status: res.status,
      ok: res.status >= 200 && res.status <= 299,
      headers: respHeaders,
      body: buf.toString('utf8'),
    };
  }

  private async readResponseWithLimit(
    res: Response,
    limitBytes: number,
    timeoutMs: number,
  ): Promise<Buffer> {
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > limitBytes) {
        throw new Error(`net_fetch: response too large (${buf.byteLength} > ${limitBytes})`);
      }
      return buf;
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const deadline = Date.now() + timeoutMs;

    try {
      for (;;) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new Error(`net_fetch: body read timed out after ${timeoutMs}ms`);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const step = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`net_fetch: body read timed out after ${timeoutMs}ms`)), remainingMs);
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        if (step.done) break;
        const val = step.value;
        total += val.byteLength;
        if (total > limitBytes) {
          throw new Error(`net_fetch: response too large (> ${limitBytes})`);
        }
        chunks.push(val);
      }
      return Buffer.concat(chunks, total);
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
  }

  private async handleBusPublish(
    sender: SessionRef,
    identity: TokenIdentity,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const topic = typeof args['topic'] === 'string' ? args['topic'] : '';
    if (!TOPIC_RE.test(topic)) {
      throw new Error(`bus.publish: invalid topic '${topic}'`);
    }
    if (identity.kind === 'plugin') {
      const prefix = `${identity.plugin.meta.id}.`;
      if (!topic.startsWith(prefix)) {
        throw new Error(`bus.publish: topic must start with '${prefix}'`);
      }
    }
    const data = args['data'] === undefined ? null : args['data'];
    const json = JSON.stringify(data);
    if (typeof json !== 'string') {
      throw new Error('bus.publish: payload not JSON-serializable');
    }
    if (Buffer.byteLength(json, 'utf8') > MAX_BUS_PAYLOAD_BYTES) {
      throw new Error('bus.publish: payload exceeds 16 KB');
    }

    const dispatchName = this.deps.secrets.launch.busDispatchName;
    const expr = `window[${JSON.stringify(dispatchName)}]?.(${JSON.stringify(topic)}, JSON.parse(${JSON.stringify(json)}))`;
    const deliveries: Promise<unknown>[] = [];
    for (const target of this.deps.getSessions()) {
      if (target.sessionId === sender.sessionId || target.kind === 'site') continue;
      if (!target.client.isOpen()) continue;
      deliveries.push(
        target.client.evaluate(expr, {
          awaitPromise: false,
          returnByValue: false,
          timeoutMs: 2000,
          ...(target.primaryContextId !== undefined ? { contextId: target.primaryContextId } : {}),
        }).catch(() => undefined),
      );
    }
    await Promise.all(deliveries);
    return { ok: true };
  }

  private async listTargets(): Promise<CdpTargetInfo[]> {
    if (this.deps.listTargetsImpl) return this.deps.listTargetsImpl();
    const res = await fetch(`http://127.0.0.1:${this.deps.getCdpPort()}/json/list`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? (data as CdpTargetInfo[]) : [];
  }

  private async injectTabTitleOverride(
    url: string,
    title: string,
    priorTargetIds: string[],
  ): Promise<void> {
    if (this.deps.injectTitleOverrideImpl) {
      await this.deps.injectTitleOverrideImpl(url, title, priorTargetIds);
      return;
    }
    const prior = new Set(priorTargetIds);
    const { CdpClient } = await import('./cdp-client');
    let parsedTargetHost = '';
    try { parsedTargetHost = new URL(url).hostname; } catch { /* ignore */ }

    const deadline = Date.now() + 5000;
    let chosen: CdpTargetInfo | undefined;

    while (Date.now() < deadline && !chosen) {
      const targets = await this.listTargets();
      chosen = targets.find(
        (t) =>
          (t.type === 'page' || t.type === 'webview') &&
          t.webSocketDebuggerUrl &&
          !prior.has(t.id) &&
          (t.url === url || (parsedTargetHost && t.url.includes(parsedTargetHost))),
      );
      if (!chosen) {
        chosen = targets.find(
          (t) =>
            (t.type === 'page' || t.type === 'webview') &&
            t.webSocketDebuggerUrl &&
            t.url === url,
        );
      }
      if (!chosen) await new Promise((r) => setTimeout(r, 150));
    }

    if (!chosen?.webSocketDebuggerUrl) return;
    if (!validateWebSocketDebuggerUrl(chosen.webSocketDebuggerUrl, this.deps.getCdpPort())) return;
    const script = `(() => {
      const LOCKED_TITLE = ${JSON.stringify(title)};
      const apply = () => { if (document.title !== LOCKED_TITLE) document.title = LOCKED_TITLE; };
      apply();
      if (typeof MutationObserver === 'function') {
        const obs = new MutationObserver(apply);
        const start = () => {
          apply();
          const target = document.querySelector('head') || document.documentElement;
          if (target) obs.observe(target, { childList: true, characterData: true, subtree: true });
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
        else start();
      }
    })();`;

    const client = new CdpClient(chosen.webSocketDebuggerUrl);
    try {
      await client.connect(3000);
      await client.call('Page.enable', {}, 3000);
      await client.call('Page.addScriptToEvaluateOnNewDocument', { source: script }, 3000);
      await client.evaluate(script, { awaitPromise: false, returnByValue: false, timeoutMs: 3000 });
    } catch {
      /* best-effort override */
    } finally {
      client.close();
    }
  }
}

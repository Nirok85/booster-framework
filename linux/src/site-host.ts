import type { CdpClient } from './cdp-client';
import type { Logger } from './logger';
import type { SecretRegistry } from './secrets';
import type { StoreCountryCache } from './store-country';

export const SITE_METHODS = new Set([
  'getSteamId',
  'getStoreCountry',
  'getRateAccountData',
  'getFriends',
  'getFriendData',
  'purchaseKey',
  'activateKey',
]);

const STEAM_ID_RE = /^[0-9]{17}$/;

export function validateSiteCall(op: string, args: unknown): Record<string, unknown> {
  if (!SITE_METHODS.has(op)) throw new Error(`unsupported site op: ${op}`);
  const obj = (args && typeof args === 'object' && !Array.isArray(args))
    ? (args as Record<string, unknown>)
    : {};

  switch (op) {
    case 'getSteamId':
    case 'getRateAccountData':
    case 'getFriends':
      return {};

    case 'getStoreCountry': {
      const sid = obj['steamId'];
      if (sid !== undefined && (typeof sid !== 'string' || !STEAM_ID_RE.test(sid))) {
        throw new Error('bad-args');
      }
      return sid === undefined ? {} : { steamId: sid };
    }

    case 'getFriendData': {
      const sid = obj['steamId'];
      if (typeof sid !== 'string' || !STEAM_ID_RE.test(sid)) {
        throw new Error('bad-args');
      }
      return { steamId: sid };
    }

    case 'purchaseKey': {
      const itemId = obj['itemId'];
      const gameName = obj['gameName'];
      if (typeof itemId !== 'number' || !Number.isInteger(itemId) || itemId <= 0) {
        throw new Error('bad-args');
      }
      if (gameName !== undefined && typeof gameName !== 'string') {
        throw new Error('bad-args');
      }
      return gameName !== undefined
        ? { itemId, gameName: gameName.slice(0, 150) }
        : { itemId };
    }

    case 'activateKey': {
      const key = obj['key'];
      if (typeof key !== 'string' || key.length === 0 || key.length > 256) {
        throw new Error('bad-args');
      }
      return { key };
    }

    default:
      throw new Error(`unsupported site op: ${op}`);
  }
}

export interface SiteSessionRef {
  client: CdpClient;
}

export interface SiteHostDeps {
  logger: Logger;
  secrets: SecretRegistry;
  storeCountries: StoreCountryCache;
  getLastObservedSteamId: () => string | null;
  getMainSession: () => CdpClient | null;
  getSharedSession: () => CdpClient | null;
}

export class SiteHost {
  private readonly opTimestamps = new Map<string, number[]>();

  constructor(private readonly deps: SiteHostDeps) {}

  private enforceRateLimit(op: string): void {
    const now = Date.now();
    const isSensitive = op === 'purchaseKey' || op === 'activateKey';
    const windowMs = 10_000;
    const maxCalls = isSensitive ? 5 : 30;
    const key = isSensitive ? `sensitive:${op}` : 'general';
    const recent = (this.opTimestamps.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= maxCalls) {
      this.opTimestamps.set(key, recent);
      throw new Error(`rate_limited: too many ${op} calls`);
    }
    recent.push(now);
    this.opTimestamps.set(key, recent);
  }

  private async resolveSiteCall(
    session: SiteSessionRef,
    requestId: number,
    payload: { ok: boolean; result?: unknown; error?: string },
  ): Promise<void> {
    if (!session.client.isOpen()) return;
    const expr = `window[${JSON.stringify(this.deps.secrets.launch.siteResolverName)}]?.(${JSON.stringify(requestId)}, ${JSON.stringify(payload)})`;
    try {
      await session.client.evaluate(expr, { awaitPromise: false, returnByValue: false, timeoutMs: 3000 });
    } catch { /* site tab closed */ }
  }

  async handleRawEnvelope(session: SiteSessionRef, rawPayload: string): Promise<void> {
    if (Buffer.byteLength(rawPayload, 'utf8') > 16 * 1024) return;
    let env: Record<string, unknown>;
    try {
      env = JSON.parse(rawPayload) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!env || typeof env !== 'object' || Array.isArray(env)) return;

    const requestId = typeof env['requestId'] === 'number' ? env['requestId'] : undefined;
    if (requestId === undefined) return;

    if (!this.deps.secrets.verifySiteToken(env['token'])) {
      await this.resolveSiteCall(session, requestId, { ok: false, error: 'unauthorized site bridge token' });
      return;
    }

    const op = typeof env['op'] === 'string' ? env['op'] : '';
    try {
      const cleanArgs = validateSiteCall(op, env['args']);
      this.enforceRateLimit(op);
      const result = await this.dispatch(op, cleanArgs);
      await this.resolveSiteCall(session, requestId, { ok: true, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.logger.warn('site-host', `op '${op}' failed: ${message}`);
      await this.resolveSiteCall(session, requestId, { ok: false, error: message });
    }
  }

  private async resolveCurrentSteamId(): Promise<string | null> {
    const shared = this.deps.getSharedSession();
    if (shared && shared.isOpen()) {
      try {
        const sid = await shared.evaluate<string | null>(
          `(() => {
            let found = null;
            try {
              const reg = window.SteamClient?.User?.RegisterForCurrentUserChanges?.((u) => {
                if (u && typeof u.strSteamID === 'string' && u.strSteamID) found = u.strSteamID;
              });
              reg?.unregister?.();
            } catch {}
            if (found) return found;
            try {
              const id = window.App?.m_cm?.steamid?.ConvertTo64BitString?.();
              if (typeof id === 'string' && id) return id;
            } catch {}
            return null;
          })()`,
          { awaitPromise: false, returnByValue: true, timeoutMs: 2500 },
        );
        if (typeof sid === 'string' && STEAM_ID_RE.test(sid)) return sid;
      } catch { /* fall through */ }
    }
    return this.deps.getLastObservedSteamId();
  }

  private async dispatch(op: string, args: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case 'getSteamId':
        return await this.resolveCurrentSteamId();

      case 'getStoreCountry': {
        const sid = typeof args['steamId'] === 'string'
          ? args['steamId']
          : await this.resolveCurrentSteamId();
        if (!sid) return null;
        return this.deps.storeCountries.get(sid);
      }

      case 'getRateAccountData': {
        const main = this.deps.getMainSession();
        if (!main || !main.isOpen()) throw new Error('sb_user_unavailable: Steam main shell not attached');
        const fnName = this.deps.secrets.launch.rateAccountData;
        return await main.evaluate(
          `window[${JSON.stringify(fnName)}]()`,
          { awaitPromise: true, returnByValue: true, timeoutMs: 25000 },
        );
      }

      case 'getFriends': {
        const main = this.deps.getMainSession();
        if (!main || !main.isOpen()) throw new Error('sb_user_unavailable: Steam main shell not attached');
        const fnName = this.deps.secrets.launch.friendsData;
        return await main.evaluate(
          `window[${JSON.stringify(fnName)}]({ op: 'list' })`,
          { awaitPromise: true, returnByValue: true, timeoutMs: 12000 },
        );
      }

      case 'getFriendData': {
        const main = this.deps.getMainSession();
        if (!main || !main.isOpen()) throw new Error('sb_user_unavailable: Steam main shell not attached');
        const fnName = this.deps.secrets.launch.friendsData;
        return await main.evaluate(
          `window[${JSON.stringify(fnName)}](${JSON.stringify({ op: 'friend', steamId: args['steamId'] })})`,
          { awaitPromise: true, returnByValue: true, timeoutMs: 25000 },
        );
      }

      case 'purchaseKey': {
        const main = this.deps.getMainSession();
        if (!main || !main.isOpen()) throw new Error('Steam main shell not attached');
        const fnName = this.deps.secrets.launch.keysPurchase;
        const itemId = args['itemId'];
        const gameName = args['gameName'];
        const callExpr = gameName !== undefined
          ? `window[${JSON.stringify(fnName)}](${JSON.stringify(itemId)}, ${JSON.stringify(gameName)})`
          : `window[${JSON.stringify(fnName)}](${JSON.stringify(itemId)})`;
        return await main.evaluate(callExpr, { awaitPromise: true, returnByValue: true, timeoutMs: 25000 });
      }

      case 'activateKey': {
        const main = this.deps.getMainSession();
        if (!main || !main.isOpen()) throw new Error('Steam main shell not attached');
        const fnName = this.deps.secrets.launch.keysActivate;
        return await main.evaluate(
          `window[${JSON.stringify(fnName)}](${JSON.stringify(args['key'])})`,
          { awaitPromise: true, returnByValue: true, timeoutMs: 30000 },
        );
      }

      default:
        throw new Error(`unsupported site op: ${op}`);
    }
  }
}

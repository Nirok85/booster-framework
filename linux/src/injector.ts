import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ContextKind } from '../../src/api/api-types';
import { BridgeRouter, type SessionRef } from './bridge-ops';
import { CdpClient } from './cdp-client';
import type { CliConfig, LinuxPaths } from './config';
import { ConfigStore } from './crypto-store';
import type { Logger } from './logger';
import { resolveAllBundles, sha256Hex, type ResolvedBundles } from './manifest';
import { SecretRegistry } from './secrets';
import { SiteHost } from './site-host';
import { StoreCountryCache } from './store-country';
import {
  classifyTarget,
  isTargetUrlAllowedForKind,
  needsDomProbe,
  STEAM_WEB_HOSTS,
  validateWebSocketDebuggerUrl,
  type CdpTargetInfo,
  type TargetDomProbe,
  type TargetKind,
} from './targets';

interface ContextMeta {
  id: number;
  origin?: string;
  isDefault: boolean;
  type?: string;
  frameId?: string;
}

interface AttachedTarget extends SessionRef {
  kind: TargetKind;
  lastUrl: string;
  lastBundleHash: string;
  docScriptId?: string;
  docGeneration: number;
  liveContexts: Map<number, ContextMeta>;
  topFrameId?: string;
  evaluatedWebPlugins: Set<string>;
}

function matchesPluginUrlPatterns(patterns: readonly string[], url: string): boolean {
  if (patterns.length === 0) return true;
  for (const pat of patterns) {
    try {
      if (new RegExp(pat).test(url)) return true;
    } catch { /* ignore */ }
  }
  return false;
}

export interface InjectorHostOptions {
  cfg: CliConfig;
  paths: LinuxPaths;
  execBaseDir: string;
  cdpPort: number;
  setupId: string;
  injectorVersion: string;
  logger: Logger;
  fetchImpl?: typeof fetch;
}

function loadTabbedShellResources(linuxBaseDir: string, controllerToken: string = ''): { controllerJs: string } {
  const controllerPath = join(linuxBaseDir, 'resources', 'tabbed_shell_controller.js.in');
  const cssPath = join(linuxBaseDir, 'resources', 'tabbed_shell_chrome_hide.css');
  const stringsPath = join(linuxBaseDir, 'strings', 'ru.json');

  const css = readFileSync(cssPath, 'utf8');
  const strings = JSON.parse(readFileSync(stringsPath, 'utf8')) as {
    injector?: { tabbed_shell?: { default_title?: string } };
  };
  const defaultTitle = strings.injector?.tabbed_shell?.default_title ?? 'Steam — браузер';
  const controllerJs = readFileSync(controllerPath, 'utf8')
    .replace('__SB_EW_CSS_LITERAL__', JSON.stringify(css))
    .replace('__CSS_RULES_PLACEHOLDER__', css)
    .replace('/* __SB_EW_CTRL_TOKEN__ */ ""', JSON.stringify(controllerToken))
    .replace(/@SB_INJECTOR_TABBED_SHELL_DEFAULT_TITLE@/g, defaultTitle);
  return { controllerJs };
}

function loadSiteBridgeSource(linuxBaseDir: string): string {
  return readFileSync(join(linuxBaseDir, 'resources', 'site_bridge.js'), 'utf8').trim();
}

export function buildManifestPrefixScript(
  bundles: ResolvedBundles,
  contextKind: ContextKind,
  secrets: SecretRegistry,
  injectorVersion: string,
): string {
  const manifestObj = {
    injectorVersion,
    contextKind,
    userDisabledPlugins: bundles.userDisabledPlugins,
    tabbedShellHints: bundles.tabbedShellHints,
    plugins: bundles.plugins.map((p) => ({
      id: p.meta.id,
      version: p.meta.version,
      apiVersion: p.meta.apiVersion,
      contextKinds: p.meta.contextKinds,
      urlPatterns: p.meta.urlPatterns,
      grantedCapabilities: p.meta.grantedCapabilities,
      required: p.required,
      ...(p.meta.subscribeTopics ? { subscribeTopics: p.meta.subscribeTopics } : {}),
      ...(p.meta.allowedHosts ? { allowedHosts: p.meta.allowedHosts } : {}),
    })),
    _sec: {
      frameworkToken: secrets.launch.frameworkToken,
      resolverName: secrets.launch.resolverName,
      busDispatchName: secrets.launch.busDispatchName,
      relaySecret: secrets.launch.relaySecret,
      ...(contextKind === ContextKind.Shared || contextKind === ContextKind.TabbedBrowser
        ? { tabbedShellToken: secrets.launch.tabbedShellToken }
        : {}),
      keysActivate: secrets.launch.keysActivate,
      rateAccountData: secrets.launch.rateAccountData,
      keysPurchase: secrets.launch.keysPurchase,
      friendsData: secrets.launch.friendsData,
    },
  };
  return `globalThis.__SB_PLUGINS_MANIFEST__ = ${JSON.stringify(manifestObj)};`;
}

export function buildPluginBootScript(pluginId: string, token: string): string {
  return `globalThis.__SB_PLUGIN_BOOT__ = ${JSON.stringify({ id: pluginId, token })};`;
}

export function extractFrameworkVersion(frameworkCode: string): string {
  const m = /version:\s*"(\d+\.\d+\.\d+(?:-[^"]+)?)"/.exec(frameworkCode);
  return m?.[1] ?? '1.0.4';
}

export function computeBundleFingerprint(bundles: ResolvedBundles, siteBridgeHash: string = ''): string {
  const canonical = {
    disabled: bundles.disabled,
    disabledMessage: bundles.disabled ? (bundles.disabledMessage ?? '') : '',
    frameworkSha256: bundles.frameworkSha256,
    siteBridgeHash,
    tabbedShellHints: [...bundles.tabbedShellHints],
    userDisabledPlugins: [...bundles.userDisabledPlugins].sort(),
    plugins: bundles.plugins.map((p) => ({
      id: p.meta.id,
      version: p.meta.version,
      apiVersion: p.meta.apiVersion,
      sha256: p.sha256,
      required: p.required,
      contextKinds: [...p.meta.contextKinds],
      urlPatterns: [...p.meta.urlPatterns],
      grantedCapabilities: [...p.meta.grantedCapabilities],
      subscribeTopics: [...(p.meta.subscribeTopics ?? [])],
      allowedHosts: [...(p.meta.allowedHosts ?? [])],
    })),
  };
  return sha256Hex(JSON.stringify(canonical));
}

export class SteamBoosterInjector {
  private readonly secrets = new SecretRegistry();
  private readonly configStore: ConfigStore;
  private readonly storeCountries: StoreCountryCache;
  private readonly bridgeRouter: BridgeRouter;
  private readonly siteHost: SiteHost;
  private readonly attached = new Map<string, AttachedTarget>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly linuxBaseDir: string;
  private bundles!: ResolvedBundles;
  private currentFingerprint = '';
  private initialized = false;
  private frameworkVersion = '1.0.4';
  private lastObservedSteamId: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private manifestPollTimer: ReturnType<typeof setInterval> | null = null;
  private watchDebounce: ReturnType<typeof setTimeout> | null = null;
  private reloadQueue: Promise<unknown> = Promise.resolve();
  private stopping = false;
  private syncing = false;
  private transitioning = false;

  constructor(private readonly opts: InjectorHostOptions) {
    this.linuxBaseDir = resolve(opts.execBaseDir);
    this.configStore = new ConfigStore(opts.paths.configsDir, opts.logger);
    this.storeCountries = new StoreCountryCache(opts.paths.storeCountriesFile);

    this.bridgeRouter = new BridgeRouter({
      cfg: opts.cfg,
      logger: opts.logger,
      setupId: opts.setupId,
      injectorVersion: opts.injectorVersion,
      getFrameworkVersion: () => this.frameworkVersion,
      configStore: this.configStore,
      storeCountries: this.storeCountries,
      secrets: this.secrets,
      getBundles: () => this.bundles,
      getCdpPort: () => this.opts.cdpPort,
      getSessions: () => this.attached.values(),
      onSteamIdObserved: (sid) => {
        this.lastObservedSteamId = sid;
      },
      fetchImpl: opts.fetchImpl,
    });

    this.siteHost = new SiteHost({
      logger: opts.logger,
      secrets: this.secrets,
      storeCountries: this.storeCountries,
      getLastObservedSteamId: () => this.lastObservedSteamId,
      getMainSession: () => {
        for (const s of this.attached.values()) {
          if (s.kind === ContextKind.Main && s.client.isOpen()) return s.client;
        }
        return null;
      },
      getSharedSession: () => {
        for (const s of this.attached.values()) {
          if (s.kind === ContextKind.Shared && s.client.isOpen()) return s.client;
        }
        return null;
      },
    });
  }

  private readSiteBridgeHash(): string {
    try {
      const p = join(this.linuxBaseDir, 'resources', 'site_bridge.js');
      if (!existsSync(p)) return '';
      return sha256Hex(readFileSync(p, 'utf8'));
    } catch {
      return '';
    }
  }

  async init(): Promise<void> {
    const initial = await resolveAllBundles(this.opts.cfg, this.opts.paths, this.linuxBaseDir, this.opts.logger);
    const siteHash = this.readSiteBridgeHash();
    this.bundles = initial;
    this.currentFingerprint = computeBundleFingerprint(initial, siteHash);
    if (initial.disabled) {
      this.secrets.clearPluginTokens();
    } else {
      this.secrets.assignPluginTokens(initial.plugins);
      this.frameworkVersion = extractFrameworkVersion(initial.frameworkCode);
      this.opts.logger.info(
        'manifest',
        `Loaded framework (${initial.frameworkSha256.slice(0, 12)}) and ${initial.plugins.length} plugin(s): ` +
          initial.plugins.map((p) => `${p.meta.id}@${p.meta.version}`).join(', '),
      );
    }
    this.initialized = true;
  }

  private bundleFingerprint(): string {
    return this.currentFingerprint;
  }

  private async fetchTargetList(): Promise<CdpTargetInfo[]> {
    const fetchFn = this.opts.fetchImpl ?? fetch;
    const res = await fetchFn(`http://127.0.0.1:${this.opts.cdpPort}/json/list`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? (data as CdpTargetInfo[]) : [];
  }

  private buildOriginGuardSnippet(kind: ContextKind): string {
    if (kind === ContextKind.Web) {
      const hostsJson = JSON.stringify(Array.from(STEAM_WEB_HOSTS));
      return `if (typeof location !== 'object' || location.protocol !== 'https:' || !${hostsJson}.includes(String(location.hostname || '').toLowerCase())) return;`;
    }
    return [
      "const __sb_href = typeof location === 'object' ? String(location.href || '') : '';",
      "const __sb_host = typeof location === 'object' ? String(location.hostname || '').toLowerCase() : '';",
      "const __sb_proto = typeof location === 'object' ? String(location.protocol || '') : '';",
      "const __sb_trusted = (__sb_proto === 'https:' && __sb_host === 'steamloopback.host') || __sb_href === 'about:blank' || __sb_href.startsWith('about:blank?') || __sb_href.startsWith('about:blank#');",
      'if (!__sb_trusted) return;',
    ].join('\n');
  }

  private async probeTargetDom(wsUrl: string): Promise<TargetDomProbe | undefined> {
    if (!validateWebSocketDebuggerUrl(wsUrl, this.opts.cdpPort)) {
      return undefined;
    }
    const probeClient = new CdpClient(wsUrl);
    try {
      await probeClient.connect(2000);
      return await probeClient.evaluate<TargetDomProbe>(
        `({
          hasAvatarHolder: !!document.querySelector('.avatarHolder'),
          hasTabbedBrowser: !!document.querySelector('.TabbedPopupBrowser'),
          hasPopupManager: typeof window.g_PopupManager !== 'undefined',
          hasMainWindowBrowserManager: typeof window.MainWindowBrowserManager !== 'undefined'
        })`,
        { awaitPromise: false, returnByValue: true, timeoutMs: 2000 },
      );
    } catch {
      return undefined;
    } finally {
      probeClient.close();
    }
  }

  private composeInjectionScript(kind: ContextKind): string {
    const guard = this.buildOriginGuardSnippet(kind);
    const prefix = buildManifestPrefixScript(this.bundles, kind, this.secrets, this.opts.injectorVersion);
    const chunks = [
      guard,
      prefix,
      this.bundles.frameworkCode,
      'const __sb_cur_href = typeof location === "object" ? String(location.href || "") : "";',
      'const __sb_booted = (typeof window === "object" && window.__sb_booted_plugins) || (typeof window === "object" ? (window.__sb_booted_plugins = Object.create(null)) : Object.create(null));',
    ];

    const userDisabled = new Set(this.bundles.userDisabledPlugins);
    for (const p of this.bundles.plugins) {
      if (!p.meta.contextKinds.includes(kind)) continue;
      if (userDisabled.has(p.meta.id) && !p.required) continue;
      const token = this.secrets.getPluginToken(p.meta.id);
      if (!token) continue;
      const patsJson = JSON.stringify(p.meta.urlPatterns);
      const idJson = JSON.stringify(p.meta.id);
      // Enforce urlPatterns BEFORE top-level plugin execution so uneligible plugins never execute top-level code.
      chunks.push(
        `try {\n` +
        `  const __sb_pats = ${patsJson};\n` +
        `  const __sb_url_ok = __sb_pats.length === 0 || __sb_pats.some((__p) => { try { return new RegExp(__p).test(__sb_cur_href); } catch { return false; } });\n` +
        `  if (__sb_url_ok) {\n` +
        `    __sb_booted[${idJson}] = true;\n` +
        `    ${buildPluginBootScript(p.meta.id, token)}\n;\n${p.bundleCode}\n` +
        `  }\n` +
        `} catch (__sb_err) { console.error('[booster] plugin init error:', __sb_err); }`,
      );
    }
    if (kind === ContextKind.TabbedBrowser) {
      const { controllerJs } = loadTabbedShellResources(this.linuxBaseDir, this.secrets.launch.tabbedShellToken);
      chunks.push(controllerJs);
    }
    return `(() => {\n${chunks.join('\n;\n')}\n})();`;
  }

  private buildSpaIncrementalWebScript(targetUrl: string, alreadyEvaluated: Set<string>): string | null {
    const guard = this.buildOriginGuardSnippet(ContextKind.Web);
    const userDisabled = new Set(this.bundles.userDisabledPlugins);
    const parts: string[] = [];
    for (const p of this.bundles.plugins) {
      if (!p.meta.contextKinds.includes(ContextKind.Web)) continue;
      if (userDisabled.has(p.meta.id) && !p.required) continue;
      if (alreadyEvaluated.has(p.meta.id)) continue;
      if (!matchesPluginUrlPatterns(p.meta.urlPatterns, targetUrl)) continue;
      const token = this.secrets.getPluginToken(p.meta.id);
      if (!token) continue;
      alreadyEvaluated.add(p.meta.id);
      const idJson = JSON.stringify(p.meta.id);
      parts.push(
        `try {\n` +
        `  if (!__sb_booted[${idJson}]) {\n` +
        `    __sb_booted[${idJson}] = true;\n` +
        `    ${buildPluginBootScript(p.meta.id, token)}\n;\n${p.bundleCode}\n` +
        `  }\n` +
        `} catch (__sb_err) { console.error('[booster] plugin SPA init error:', __sb_err); }`,
      );
    }
    if (parts.length === 0) return null;
    return `(() => {\n${guard}\nconst __sb_booted = (typeof window === "object" && window.__sb_booted_plugins) || (typeof window === "object" ? (window.__sb_booted_plugins = Object.create(null)) : Object.create(null));\n${parts.join('\n;\n')}\n})();`;
  }

  private composeSiteBridgeScript(): string {
    const src = loadSiteBridgeSource(this.linuxBaseDir);
    const opts = {
      bindingName: this.secrets.launch.siteBindingName,
      resolverName: this.secrets.launch.siteResolverName,
      token: this.secrets.launch.siteToken,
      version: this.opts.injectorVersion,
      origin: this.opts.cfg.frontOrigin,
    };
    return `(${src})(${JSON.stringify(opts)});`;
  }

  private async attachAndInject(target: CdpTargetInfo, kind: TargetKind): Promise<void> {
    if (!target.webSocketDebuggerUrl || kind === 'ignore') return;
    if (!validateWebSocketDebuggerUrl(target.webSocketDebuggerUrl, this.opts.cdpPort)) {
      this.opts.logger.warn('cdp', `Rejected unexpected webSocketDebuggerUrl on ${target.id}: ${target.webSocketDebuggerUrl}`);
      return;
    }
    if (this.bundles.disabled) return;

    const client = new CdpClient(target.webSocketDebuggerUrl);
    await client.connect(4000);

    const liveContexts = new Map<number, ContextMeta>();
    const session: AttachedTarget = {
      sessionId: target.id,
      targetId: target.id,
      kind,
      lastUrl: target.url,
      lastBundleHash: this.currentFingerprint,
      client,
      docGeneration: 1,
      liveContexts,
      evaluatedWebPlugins: new Set<string>(),
      isContextAlive: (ctxId: number) => {
        if (liveContexts.size === 0) return true;
        const meta = liveContexts.get(ctxId);
        return Boolean(meta && meta.isDefault && meta.type !== 'isolated');
      },
    };
    this.attached.set(target.id, session);

    client.onClose(() => {
      liveContexts.clear();
      if (this.attached.get(target.id) === session) {
        this.attached.delete(target.id);
      }
      this.opts.logger.debug('cdp', `Detached target ${target.id} (${kind})`);
    });

    client.on('Runtime.executionContextCreated', (params) => {
      const ctxObj = params['context'] as Record<string, unknown> | undefined;
      if (!ctxObj || typeof ctxObj['id'] !== 'number') return;
      const aux = (ctxObj['auxData'] && typeof ctxObj['auxData'] === 'object')
        ? (ctxObj['auxData'] as Record<string, unknown>)
        : undefined;
      const isDefault = aux?.['isDefault'] !== false;
      const type = typeof aux?.['type'] === 'string' ? (aux['type'] as string) : undefined;
      const frameId = typeof aux?.['frameId'] === 'string' ? (aux['frameId'] as string) : undefined;
      const origin = typeof ctxObj['origin'] === 'string' ? (ctxObj['origin'] as string) : undefined;
      const id = ctxObj['id'] as number;
      if (!session.topFrameId && frameId && isDefault && type !== 'isolated') {
        session.topFrameId = frameId;
      }
      if (session.topFrameId && frameId && frameId !== session.topFrameId) {
        return;
      }
      liveContexts.set(id, { id, origin, isDefault, type, frameId });
      if (isDefault && type !== 'isolated') {
        session.primaryContextId = id;
      }
    });

    client.on('Runtime.executionContextDestroyed', (params) => {
      const id = params['executionContextId'];
      if (typeof id === 'number') {
        liveContexts.delete(id);
        if (session.primaryContextId === id) {
          session.primaryContextId = undefined;
        }
      }
    });

    client.on('Runtime.executionContextsCleared', () => {
      liveContexts.clear();
      session.primaryContextId = undefined;
      session.docGeneration += 1;
      session.evaluatedWebPlugins.clear();
    });

    client.on('Page.frameNavigated', (params) => {
      const frame = params['frame'] as Record<string, unknown> | undefined;
      if (!frame || frame['parentId'] !== undefined) return;
      const frameId = typeof frame['id'] === 'string' ? (frame['id'] as string) : undefined;
      if (frameId) session.topFrameId = frameId;
      const newUrl = typeof frame['url'] === 'string' ? (frame['url'] as string) : '';
      session.lastUrl = newUrl;
      session.docGeneration += 1;
      session.evaluatedWebPlugins.clear();
      if (!isTargetUrlAllowedForKind(session.kind, newUrl, this.opts.cfg.frontOrigin)) {
        this.opts.logger.info('injector', `Detaching ${session.kind} target ${target.id} on navigation -> ${newUrl}`);
        void this.detachSession(target.id, session);
      }
    });

    client.on('Page.navigatedWithinDocument', (params) => {
      const newUrl = typeof params['url'] === 'string' ? (params['url'] as string) : '';
      if (!newUrl) return;
      session.lastUrl = newUrl;
      if (!isTargetUrlAllowedForKind(session.kind, newUrl, this.opts.cfg.frontOrigin)) {
        this.opts.logger.info('injector', `Detaching ${session.kind} target ${target.id} on SPA navigation -> ${newUrl}`);
        void this.detachSession(target.id, session);
        return;
      }
      if (session.kind === ContextKind.Web && !this.bundles.disabled) {
        const spaScript = this.buildSpaIncrementalWebScript(newUrl, session.evaluatedWebPlugins);
        if (spaScript) {
          void session.client.evaluate(spaScript, {
            awaitPromise: false,
            returnByValue: false,
            timeoutMs: 5000,
            ...(session.primaryContextId !== undefined ? { contextId: session.primaryContextId } : {}),
          }).catch(() => {});
        }
      }
    });

    await client.call('Runtime.enable', {}, 4000);
    await client.call('Page.enable', {}, 4000);

    const isBindingContextValid = (execCtxId: number | undefined): boolean => {
      if (execCtxId === undefined) return true;
      if (liveContexts.size === 0) return true;
      const meta = liveContexts.get(execCtxId);
      if (!meta || !meta.isDefault || meta.type === 'isolated') return false;
      if (session.topFrameId && meta.frameId && meta.frameId !== session.topFrameId) return false;
      if (meta.origin && meta.origin !== 'null') {
        if (session.kind === 'site' && meta.origin !== this.opts.cfg.frontOrigin) return false;
        if (session.kind === ContextKind.Web) {
          try {
            const p = new URL(meta.origin);
            if (p.protocol !== 'https:' || !STEAM_WEB_HOSTS.has(p.hostname.toLowerCase())) return false;
          } catch {
            return false;
          }
        }
      }
      return true;
    };

    if (kind === 'site') {
      const bindingName = this.secrets.launch.siteBindingName;
      await client.call('Runtime.addBinding', { name: bindingName }, 4000);
      client.on('Runtime.bindingCalled', (params) => {
        if (params['name'] !== bindingName) return;
        const execCtxId = typeof params['executionContextId'] === 'number'
          ? (params['executionContextId'] as number)
          : undefined;
        if (!isBindingContextValid(execCtxId)) return;
        const payload = typeof params['payload'] === 'string' ? params['payload'] : '';
        void this.siteHost.handleRawEnvelope(session, payload, execCtxId);
      });
      const script = this.composeSiteBridgeScript();
      const docRes = await client.call<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', {
        source: script,
      }, 4000);
      session.docScriptId = docRes.identifier;
      await client.evaluate(script, {
        awaitPromise: false,
        returnByValue: false,
        timeoutMs: 5000,
        ...(session.primaryContextId !== undefined ? { contextId: session.primaryContextId } : {}),
      });
      this.opts.logger.info('injector', `Injected site bridge into ${target.id} (${target.url})`);
      return;
    }

    await client.call('Runtime.addBinding', { name: '__sb_native' }, 4000);
    client.on('Runtime.bindingCalled', (params) => {
      if (params['name'] !== '__sb_native') return;
      const execCtxId = typeof params['executionContextId'] === 'number'
        ? (params['executionContextId'] as number)
        : undefined;
      if (!isBindingContextValid(execCtxId)) return;
      const payload = typeof params['payload'] === 'string' ? params['payload'] : '';
      void this.bridgeRouter.handleRawEnvelope(session, payload, execCtxId);
    });

    const contextKind = kind as ContextKind;
    await this.evaluateBundlesIntoSession(session, contextKind);
  }

  private async evaluateBundlesIntoSession(session: AttachedTarget, kind: ContextKind): Promise<void> {
    if (kind === ContextKind.Web) {
      // On Web pages, re-evaluate on every navigation automatically via Page.addScriptToEvaluateOnNewDocument.
      if (session.docScriptId) {
        try {
          await session.client.call('Page.removeScriptToEvaluateOnNewDocument', {
            identifier: session.docScriptId,
          }, 2000);
        } catch { /* ignore */ }
      }
      session.evaluatedWebPlugins.clear();
      const script = this.composeInjectionScript(kind);
      const docRes = await session.client.call<{ identifier?: string }>(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: script },
        4000,
      );
      session.docScriptId = docRes.identifier;
      await session.client.evaluate(script, {
        awaitPromise: false,
        returnByValue: false,
        timeoutMs: 8000,
        ...(session.primaryContextId !== undefined ? { contextId: session.primaryContextId } : {}),
      });
      for (const p of this.bundles.plugins) {
        if (p.meta.contextKinds.includes(kind) && matchesPluginUrlPatterns(p.meta.urlPatterns, session.lastUrl)) {
          session.evaluatedWebPlugins.add(p.meta.id);
        }
      }
      session.lastBundleHash = this.bundleFingerprint();
      this.opts.logger.info('injector', `Injected ${kind} target ${session.targetId} (${session.lastUrl})`);
      return;
    }

    const ctxOpt = session.primaryContextId !== undefined ? { contextId: session.primaryContextId } : {};
    const guard = this.buildOriginGuardSnippet(kind);
    // Main / Shared / TabbedBrowser: evaluate sequentially with per-plugin isolation & origin guard.
    const prefixAndFw = `(() => {\n${guard}\n${buildManifestPrefixScript(this.bundles, kind, this.secrets, this.opts.injectorVersion)}\n;\n${this.bundles.frameworkCode}\n})();`;
    await session.client.evaluate(prefixAndFw, { awaitPromise: false, returnByValue: false, timeoutMs: 8000, ...ctxOpt });

    const userDisabled = new Set(this.bundles.userDisabledPlugins);
    for (const p of this.bundles.plugins) {
      if (!p.meta.contextKinds.includes(kind)) continue;
      if (userDisabled.has(p.meta.id) && !p.required) continue;
      const token = this.secrets.getPluginToken(p.meta.id);
      if (!token) continue;
      const pluginScript = `(() => {\n${guard}\ntry {\n${buildPluginBootScript(p.meta.id, token)}\n;\n${p.bundleCode}\n} catch (__sb_err) { console.error('[booster] plugin init error:', __sb_err); }\n})();`;
      try {
        await session.client.evaluate(pluginScript, { awaitPromise: false, returnByValue: false, timeoutMs: 8000, ...ctxOpt });
      } catch (err) {
        this.opts.logger.warn('injector', `Plugin '${p.meta.id}' evaluate failed on ${session.targetId}: ${String(err)}`);
      }
    }

    if (kind === ContextKind.TabbedBrowser) {
      const { controllerJs } = loadTabbedShellResources(this.linuxBaseDir, this.secrets.launch.tabbedShellToken);
      await session.client.evaluate(`(() => {\n${guard}\n${controllerJs}\n})();`, {
        awaitPromise: false,
        returnByValue: false,
        timeoutMs: 5000,
        ...ctxOpt,
      });
    }

    session.lastBundleHash = this.bundleFingerprint();
    this.opts.logger.info('injector', `Injected ${kind} target ${session.targetId}`);
  }

  private async detachSession(id: string, session: AttachedTarget): Promise<void> {
    if (session.docScriptId && session.client.isOpen()) {
      try {
        await session.client.call('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: session.docScriptId,
        }, 1500);
      } catch { /* target closed */ }
    }
    session.docScriptId = undefined;
    session.client.close();
    if (this.attached.get(id) === session) {
      this.attached.delete(id);
    }
  }

  private async deactivateAllSessions(): Promise<{ attempted: number; confirmed: number }> {
    const reverseOrder: Record<string, number> = {
      site: 0,
      [ContextKind.Web]: 1,
      [ContextKind.Main]: 2,
      [ContextKind.TabbedBrowser]: 3,
      [ContextKind.Shared]: 4,
    };
    const entries = Array.from(this.attached.entries()).sort(
      ([, a], [, b]) => (reverseOrder[a.kind] ?? 9) - (reverseOrder[b.kind] ?? 9),
    );
    let attempted = 0;
    let confirmed = 0;
    for (const [id, session] of entries) {
      if (session.client.isOpen()) {
        attempted += 1;
        let rolledBack = false;
        try {
          if (session.kind === 'site') {
            rolledBack = Boolean(
              await session.client.evaluate<boolean>(
                `(() => {
                  try {
                    if (typeof window.__sb_linux_site_cleanup === 'function') {
                      window.__sb_linux_site_cleanup();
                      return true;
                    }
                  } catch {}
                  return typeof window.SteamBooster === 'undefined';
                })();`,
                { awaitPromise: false, returnByValue: true, timeoutMs: 2500 },
              ),
            );
          } else {
            rolledBack = Boolean(
              await session.client.evaluate<boolean>(
                `(() => {
                  try { window.__sb_relay_teardown?.(); } catch {}
                  try { window.__sb_internal?.rollbackAll?.(); } catch {}
                  return true;
                })();`,
                { awaitPromise: false, returnByValue: true, timeoutMs: 2500 },
              ),
            );
          }
        } catch {
          rolledBack = false;
        }
        if (rolledBack) confirmed += 1;

        const bindingName = session.kind === 'site' ? this.secrets.launch.siteBindingName : '__sb_native';
        try {
          await session.client.call('Runtime.removeBinding', { name: bindingName }, 1500);
        } catch { /* binding absent or target closing */ }

        if (session.docScriptId) {
          try {
            await session.client.call('Page.removeScriptToEvaluateOnNewDocument', {
              identifier: session.docScriptId,
            }, 1500);
          } catch { /* target closing */ }
          session.docScriptId = undefined;
        }
      }
      session.client.close();
      if (this.attached.get(id) === session) {
        this.attached.delete(id);
      }
    }
    this.opts.logger.info('injector', `Deactivated sessions: confirmed=${confirmed}/${attempted}`);
    return { attempted, confirmed };
  }

  private async syncTargetsOnceInternal(): Promise<void> {
    if (this.stopping) return;
    const targets = await this.fetchTargetList();
    const liveIds = new Set(targets.map((t) => t.id));

    for (const [id, session] of this.attached) {
      if (!liveIds.has(id) || !session.client.isOpen()) {
        session.client.close();
        this.attached.delete(id);
      }
    }

    if (this.bundles.disabled) {
      if (this.attached.size > 0) {
        await this.deactivateAllSessions();
      }
      return;
    }

    // Classify targets, probing ambiguous Steam internal windows.
    const classified: Array<{ target: CdpTargetInfo; kind: TargetKind }> = [];
    for (const t of targets) {
      if (!validateWebSocketDebuggerUrl(t.webSocketDebuggerUrl, this.opts.cdpPort)) {
        continue;
      }
      const existing = this.attached.get(t.id);
      if (existing) {
        // Detach immediately if target navigated outside its kind's allowed origin set (e.g. web -> evil.com).
        if (!isTargetUrlAllowedForKind(existing.kind, t.url ?? '', this.opts.cfg.frontOrigin)) {
          this.opts.logger.info('injector', `Detaching ${existing.kind} target ${t.id} after origin change -> ${t.url}`);
          await this.detachSession(t.id, existing);
          // Fall through in case it navigated into another injectable origin (e.g. web -> site).
        } else {
          existing.lastUrl = t.url;
          continue;
        }
      }
      let probe: TargetDomProbe | undefined;
      if (needsDomProbe(t) && t.webSocketDebuggerUrl) {
        probe = await this.probeTargetDom(t.webSocketDebuggerUrl);
      }
      const kind = classifyTarget(t, this.opts.cfg.frontOrigin, probe, this.opts.cdpPort);
      if (kind !== 'ignore') classified.push({ target: t, kind });
    }

    // Inject SharedJSContext FIRST so relay is ready before Main/Web attach.
    const order: Record<string, number> = {
      [ContextKind.Shared]: 0,
      [ContextKind.TabbedBrowser]: 1,
      [ContextKind.Main]: 2,
      [ContextKind.Web]: 3,
      site: 4,
    };
    classified.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));

    for (const { target, kind } of classified) {
      try {
        await this.attachAndInject(target, kind);
      } catch (err) {
        this.opts.logger.warn('injector', `Failed attaching target ${target.id} (${kind}): ${String(err)}`);
      }
    }
  }

  async syncTargetsOnce(): Promise<void> {
    if (this.syncing || this.transitioning || this.stopping) return;
    this.syncing = true;
    try {
      await this.syncTargetsOnceInternal();
    } finally {
      this.syncing = false;
    }
  }

  private refreshWatchers(): void {
    if (!this.opts.cfg.watch || this.stopping) return;
    const desiredDirs = new Set<string>();
    if (this.bundles.frameworkPath) desiredDirs.add(dirname(this.bundles.frameworkPath));
    for (const p of this.bundles.plugins) {
      if (p.bundlePath) desiredDirs.add(dirname(p.bundlePath));
    }
    for (const dir of desiredDirs) {
      if (this.watchers.has(dir)) continue;
      try {
        const w = watch(dir, (_ev, filename) => {
          if (!filename || (!filename.endsWith('.js') && !filename.endsWith('.meta.json'))) return;
          if (this.watchDebounce) clearTimeout(this.watchDebounce);
          this.watchDebounce = setTimeout(() => {
            void this.checkAndReloadNow('watch').catch((err) => {
              this.opts.logger.error('watch', `Hot-reload error: ${String(err)}`);
            });
          }, 220);
        });
        this.watchers.set(dir, w);
        this.opts.logger.info('watch', `Watching ${dir}`);
      } catch (err) {
        this.opts.logger.warn('watch', `Could not watch ${dir}: ${String(err)}`);
      }
    }
  }

  async checkAndReloadNow(reason: 'poll' | 'watch' | 'manual' = 'manual'): Promise<boolean> {
    const task = async (): Promise<boolean> => {
      if (this.stopping) return false;
      const nextBundles = await resolveAllBundles(
        this.opts.cfg,
        this.opts.paths,
        this.linuxBaseDir,
        this.opts.logger,
      );
      const nextFp = computeBundleFingerprint(nextBundles, this.readSiteBridgeHash());
      if (this.initialized && nextFp === this.currentFingerprint) {
        return false;
      }

      while (this.syncing) {
        await new Promise((r) => setTimeout(r, 15));
      }
      if (this.stopping) return false;
      this.transitioning = true;
      try {
        this.opts.logger.info(
          reason,
          nextBundles.disabled
            ? 'Manifest disabled — deactivating all active sessions'
            : 'Generation change detected — transitioning bundles cleanly',
        );

        if (nextBundles.disabled) {
          await this.deactivateAllSessions();
          this.bundles = nextBundles;
          this.currentFingerprint = nextFp;
          this.secrets.clearPluginTokens();
          return true;
        }

        // Roll back active targets in reverse dependency order before rotating tokens/bundles.
        const reverseOrder: Record<string, number> = {
          site: 0,
          [ContextKind.Web]: 1,
          [ContextKind.Main]: 2,
          [ContextKind.TabbedBrowser]: 3,
          [ContextKind.Shared]: 4,
        };
        const currentSessions = Array.from(this.attached.values()).sort(
          (a, b) => (reverseOrder[a.kind] ?? 9) - (reverseOrder[b.kind] ?? 9),
        );
        for (const session of currentSessions) {
          if (!session.client.isOpen()) continue;
          try {
            if (session.kind === 'site') {
              await session.client.evaluate(
                `(() => { try { window.__sb_linux_site_cleanup?.(); } catch {} })();`,
                { awaitPromise: false, returnByValue: false, timeoutMs: 2500 },
              );
              if (session.docScriptId) {
                try {
                  await session.client.call('Page.removeScriptToEvaluateOnNewDocument', {
                    identifier: session.docScriptId,
                  }, 1500);
                } catch { /* ignore */ }
                session.docScriptId = undefined;
              }
            } else {
              await session.client.evaluate(
                `(() => {
                  try { window.__sb_relay_teardown?.(); } catch {}
                  try { window.__sb_internal?.rollbackAll?.(); } catch {}
                  try { delete window.__sb_booted_plugins; } catch {}
                })();`,
                { awaitPromise: false, returnByValue: false, timeoutMs: 3000 },
              );
            }
          } catch { /* ignore */ }
        }

        // Commit generation & rotate tokens ONLY once old sessions are rolled back.
        this.bundles = nextBundles;
        this.currentFingerprint = nextFp;
        this.frameworkVersion = extractFrameworkVersion(nextBundles.frameworkCode);
        this.secrets.assignPluginTokens(nextBundles.plugins);
        this.initialized = true;

        this.opts.logger.info(
          'manifest',
          `Active generation: framework (${nextBundles.frameworkSha256.slice(0, 12)}) and ${nextBundles.plugins.length} plugin(s)`,
        );

        const forwardOrder: Record<string, number> = {
          [ContextKind.Shared]: 0,
          [ContextKind.TabbedBrowser]: 1,
          [ContextKind.Main]: 2,
          [ContextKind.Web]: 3,
          site: 4,
        };
        const orderedSessions = Array.from(this.attached.values()).sort(
          (a, b) => (forwardOrder[a.kind] ?? 9) - (forwardOrder[b.kind] ?? 9),
        );

        for (const session of orderedSessions) {
          if (!session.client.isOpen()) continue;
          try {
            if (session.kind === 'site') {
              const script = this.composeSiteBridgeScript();
              const docRes = await session.client.call<{ identifier?: string }>(
                'Page.addScriptToEvaluateOnNewDocument',
                { source: script },
                4000,
              );
              session.docScriptId = docRes.identifier;
              await session.client.evaluate(script, { awaitPromise: false, returnByValue: false, timeoutMs: 5000 });
              session.lastBundleHash = nextFp;
            } else if (session.kind === ContextKind.Web) {
              await this.evaluateBundlesIntoSession(session, ContextKind.Web);
              await session.client.call('Page.reload', { ignoreCache: false }, 4000);
            } else {
              await this.evaluateBundlesIntoSession(session, session.kind as ContextKind);
            }
          } catch (err) {
            this.opts.logger.warn(reason, `Hot-reload failed on ${session.targetId}: ${String(err)}`);
          }
        }

        // Attach any targets that were detached while previously disabled.
        await this.syncTargetsOnceInternal();
        this.refreshWatchers();
        return true;
      } finally {
        this.transitioning = false;
      }
    };

    const next = this.reloadQueue.then(task, task);
    this.reloadQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async hotReloadAll(): Promise<void> {
    await this.checkAndReloadNow('manual');
  }

  startLoops(): void {
    this.pollTimer = setInterval(() => {
      void this.syncTargetsOnce().catch((err) => {
        this.opts.logger.debug('poll', `Target poll failed: ${String(err)}`);
      });
    }, 1500);

    if (this.opts.cfg.manifestUrl) {
      const intervalMs = Math.max(5000, this.opts.cfg.manifestPollIntervalSec * 1000);
      this.manifestPollTimer = setInterval(() => {
        void this.checkAndReloadNow('poll').catch((err) => {
          this.opts.logger.warn('manifest', `Manifest poll failed: ${String(err)}`);
        });
      }, intervalMs);
    }

    this.refreshWatchers();
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.manifestPollTimer) clearInterval(this.manifestPollTimer);
    if (this.watchDebounce) clearTimeout(this.watchDebounce);
    for (const w of this.watchers.values()) {
      try { w.close(); } catch { /* ignore */ }
    }
    this.watchers.clear();

    await this.deactivateAllSessions();
  }
}

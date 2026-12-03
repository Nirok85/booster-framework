import { readFileSync, watch, type FSWatcher } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ContextKind } from '../../src/api/api-types';
import { BridgeRouter, type SessionRef } from './bridge-ops';
import { CdpClient } from './cdp-client';
import type { CliConfig, LinuxPaths } from './config';
import { ConfigStore } from './crypto-store';
import type { Logger } from './logger';
import { resolveAllBundles, type ResolvedBundles } from './manifest';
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

interface AttachedTarget extends SessionRef {
  kind: TargetKind;
  lastUrl: string;
  lastBundleHash: string;
  docScriptId?: string;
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

function loadTabbedShellResources(linuxBaseDir: string): { controllerJs: string } {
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

export class SteamBoosterInjector {
  private readonly secrets = new SecretRegistry();
  private readonly configStore: ConfigStore;
  private readonly storeCountries: StoreCountryCache;
  private readonly bridgeRouter: BridgeRouter;
  private readonly siteHost: SiteHost;
  private readonly attached = new Map<string, AttachedTarget>();
  private readonly watchers: FSWatcher[] = [];
  private readonly linuxBaseDir: string;
  private bundles!: ResolvedBundles;
  private frameworkVersion = '1.0.4';
  private lastObservedSteamId: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private manifestPollTimer: ReturnType<typeof setInterval> | null = null;
  private watchDebounce: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;
  private syncing = false;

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

  async init(): Promise<void> {
    await this.reloadBundles();
  }

  private async reloadBundles(): Promise<void> {
    this.bundles = await resolveAllBundles(this.opts.cfg, this.opts.paths, this.linuxBaseDir, this.opts.logger);
    this.secrets.assignPluginTokens(this.bundles.plugins);
    this.frameworkVersion = extractFrameworkVersion(this.bundles.frameworkCode);
    this.opts.logger.info(
      'manifest',
      `Loaded framework (${this.bundles.frameworkSha256.slice(0, 12)}) and ${this.bundles.plugins.length} plugin(s): ` +
        this.bundles.plugins.map((p) => `${p.meta.id}@${p.meta.version}`).join(', '),
    );
  }

  private bundleFingerprint(): string {
    const parts = [this.bundles.frameworkSha256, ...this.bundles.plugins.map((p) => `${p.meta.id}:${p.sha256}`)];
    return parts.join('|');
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
    const chunks = [guard, prefix, this.bundles.frameworkCode];

    const userDisabled = new Set(this.bundles.userDisabledPlugins);
    for (const p of this.bundles.plugins) {
      if (!p.meta.contextKinds.includes(kind)) continue;
      if (userDisabled.has(p.meta.id) && !p.required) continue;
      const token = this.secrets.getPluginToken(p.meta.id);
      if (!token) continue;
      chunks.push(
        `try {\n${buildPluginBootScript(p.meta.id, token)}\n;\n${p.bundleCode}\n} catch (__sb_err) { console.error('[booster] plugin init error:', __sb_err); }`,
      );
    }
    if (kind === ContextKind.TabbedBrowser) {
      const { controllerJs } = loadTabbedShellResources(this.linuxBaseDir);
      chunks.push(controllerJs);
    }
    return `(() => {\n${chunks.join('\n;\n')}\n})();`;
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

    const session: AttachedTarget = {
      sessionId: target.id,
      targetId: target.id,
      kind,
      lastUrl: target.url,
      lastBundleHash: this.bundleFingerprint(),
      client,
    };
    this.attached.set(target.id, session);

    client.onClose(() => {
      if (this.attached.get(target.id) === session) {
        this.attached.delete(target.id);
      }
      this.opts.logger.debug('cdp', `Detached target ${target.id} (${kind})`);
    });

    await client.call('Runtime.enable', {}, 4000);
    await client.call('Page.enable', {}, 4000);

    if (kind === 'site') {
      const bindingName = this.secrets.launch.siteBindingName;
      await client.call('Runtime.addBinding', { name: bindingName }, 4000);
      client.on('Runtime.bindingCalled', (params) => {
        if (params['name'] !== bindingName) return;
        const payload = typeof params['payload'] === 'string' ? params['payload'] : '';
        void this.siteHost.handleRawEnvelope(session, payload);
      });
      const script = this.composeSiteBridgeScript();
      const docRes = await client.call<{ identifier?: string }>('Page.addScriptToEvaluateOnNewDocument', {
        source: script,
      }, 4000);
      session.docScriptId = docRes.identifier;
      await client.evaluate(script, { awaitPromise: false, returnByValue: false, timeoutMs: 5000 });
      this.opts.logger.info('injector', `Injected site bridge into ${target.id} (${target.url})`);
      return;
    }

    await client.call('Runtime.addBinding', { name: '__sb_native' }, 4000);
    client.on('Runtime.bindingCalled', (params) => {
      if (params['name'] !== '__sb_native') return;
      const payload = typeof params['payload'] === 'string' ? params['payload'] : '';
      void this.bridgeRouter.handleRawEnvelope(session, payload);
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
      const script = this.composeInjectionScript(kind);
      const docRes = await session.client.call<{ identifier?: string }>(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: script },
        4000,
      );
      session.docScriptId = docRes.identifier;
      await session.client.evaluate(script, { awaitPromise: false, returnByValue: false, timeoutMs: 8000 });
      session.lastBundleHash = this.bundleFingerprint();
      this.opts.logger.info('injector', `Injected ${kind} target ${session.targetId} (${session.lastUrl})`);
      return;
    }

    const guard = this.buildOriginGuardSnippet(kind);
    // Main / Shared / TabbedBrowser: evaluate sequentially with per-plugin isolation & origin guard.
    const prefixAndFw = `(() => {\n${guard}\n${buildManifestPrefixScript(this.bundles, kind, this.secrets, this.opts.injectorVersion)}\n;\n${this.bundles.frameworkCode}\n})();`;
    await session.client.evaluate(prefixAndFw, { awaitPromise: false, returnByValue: false, timeoutMs: 8000 });

    const userDisabled = new Set(this.bundles.userDisabledPlugins);
    for (const p of this.bundles.plugins) {
      if (!p.meta.contextKinds.includes(kind)) continue;
      if (userDisabled.has(p.meta.id) && !p.required) continue;
      const token = this.secrets.getPluginToken(p.meta.id);
      if (!token) continue;
      const pluginScript = `(() => {\n${guard}\ntry {\n${buildPluginBootScript(p.meta.id, token)}\n;\n${p.bundleCode}\n} catch (__sb_err) { console.error('[booster] plugin init error:', __sb_err); }\n})();`;
      try {
        await session.client.evaluate(pluginScript, { awaitPromise: false, returnByValue: false, timeoutMs: 8000 });
      } catch (err) {
        this.opts.logger.warn('injector', `Plugin '${p.meta.id}' evaluate failed on ${session.targetId}: ${String(err)}`);
      }
    }

    if (kind === ContextKind.TabbedBrowser) {
      const { controllerJs } = loadTabbedShellResources(this.linuxBaseDir);
      await session.client.evaluate(`(() => {\n${guard}\n${controllerJs}\n})();`, {
        awaitPromise: false,
        returnByValue: false,
        timeoutMs: 5000,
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

  async syncTargetsOnce(): Promise<void> {
    if (this.syncing || this.stopping) return;
    this.syncing = true;
    try {
      const targets = await this.fetchTargetList();
      const liveIds = new Set(targets.map((t) => t.id));

      for (const [id, session] of this.attached) {
        if (!liveIds.has(id) || !session.client.isOpen()) {
          session.client.close();
          this.attached.delete(id);
        }
      }

      if (this.bundles.disabled) return;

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
    } finally {
      this.syncing = false;
    }
  }

  async hotReloadAll(): Promise<void> {
    this.opts.logger.info('watch', 'Bundle change detected — rolling back and re-injecting...');
    await this.reloadBundles();

    // Roll back existing targets before re-injecting.
    for (const session of this.attached.values()) {
      if (!session.client.isOpen()) continue;
      if (session.kind === 'site') continue;
      try {
        await session.client.evaluate(
          `(() => {
            try { window.__sb_relay_teardown?.(); } catch {}
            try { window.__sb_internal?.rollbackAll?.(); } catch {}
          })();`,
          { awaitPromise: false, returnByValue: false, timeoutMs: 3000 },
        );
      } catch { /* ignore */ }
    }

    const fp = this.bundleFingerprint();
    for (const session of this.attached.values()) {
      if (!session.client.isOpen()) continue;
      if (session.kind === 'site') continue;
      if (session.lastBundleHash === fp) continue;
      try {
        if (session.kind === ContextKind.Web) {
          await this.evaluateBundlesIntoSession(session, ContextKind.Web);
          await session.client.call('Page.reload', { ignoreCache: false }, 4000);
        } else {
          await this.evaluateBundlesIntoSession(session, session.kind as ContextKind);
        }
      } catch (err) {
        this.opts.logger.warn('watch', `Hot-reload failed on ${session.targetId}: ${String(err)}`);
      }
    }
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
        const prev = this.bundleFingerprint();
        void this.reloadBundles().then(() => {
          if (this.bundleFingerprint() !== prev) {
            return this.hotReloadAll();
          }
          return undefined;
        }).catch((err) => {
          this.opts.logger.warn('manifest', `Manifest poll failed: ${String(err)}`);
        });
      }, intervalMs);
    }

    if (this.opts.cfg.watch) {
      const watchDirs = new Set<string>([dirname(this.bundles.frameworkPath)]);
      for (const p of this.bundles.plugins) watchDirs.add(dirname(p.bundlePath));
      for (const dir of watchDirs) {
        try {
          const w = watch(dir, (_ev, filename) => {
            if (!filename || (!filename.endsWith('.js') && !filename.endsWith('.meta.json'))) return;
            if (this.watchDebounce) clearTimeout(this.watchDebounce);
            this.watchDebounce = setTimeout(() => {
              void this.hotReloadAll().catch((err) => {
                this.opts.logger.error('watch', `Hot-reload error: ${String(err)}`);
              });
            }, 220);
          });
          this.watchers.push(w);
          this.opts.logger.info('watch', `Watching ${dir}`);
        } catch (err) {
          this.opts.logger.warn('watch', `Could not watch ${dir}: ${String(err)}`);
        }
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.manifestPollTimer) clearInterval(this.manifestPollTimer);
    if (this.watchDebounce) clearTimeout(this.watchDebounce);
    for (const w of this.watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    this.watchers.length = 0;

    for (const session of this.attached.values()) {
      if (!session.client.isOpen()) continue;
      try {
        if (session.kind === 'site') {
          await session.client.evaluate(`window.__sb_linux_site_cleanup?.();`, { timeoutMs: 1500 });
        } else {
          await session.client.evaluate(
            `(() => { try { window.__sb_relay_teardown?.(); } catch {} try { window.__sb_internal?.rollbackAll?.(); } catch {} })();`,
            { timeoutMs: 1500 },
          );
        }
      } catch { /* ignore */ }
      session.client.close();
    }
    this.attached.clear();
  }
}

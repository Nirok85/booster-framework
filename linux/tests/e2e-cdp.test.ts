import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as vm from 'node:vm';
import type { ServerWebSocket } from 'bun';
import { parseCliArgs, resolveXdgPaths } from '../src/config';
import { SteamBoosterInjector } from '../src/injector';
import { Logger } from '../src/logger';

interface TargetSpec {
  id: string;
  type: 'page' | 'webview';
  title: string;
  url: string;
}

interface TargetState {
  spec: TargetSpec;
  ws?: ServerWebSocket<{ targetId: string }>;
  ctx: Record<string, unknown>;
  bindings: Set<string>;
  newDocScripts: Map<string, string>;
  nextDocId: number;
  evalLog: string[];
  reloadCount: number;
}

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sb-linux-e2e-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTargetContext(targetId: string, emitBinding: (name: string, payload: unknown) => void): Record<string, unknown> {
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const targetOrigin = targetId === 'site1' ? 'https://steambalance.cc' : 'https://store.steampowered.com';
  const ctx: Record<string, unknown> = {
    console,
    crypto: globalThis.crypto,
    Event: globalThis.Event,
    setTimeout,
    clearTimeout,
    origin: targetOrigin,
    location: { origin: targetOrigin },
    document: {
      title: targetId,
      readyState: 'complete',
      head: null,
      documentElement: {},
      addEventListener: () => {},
      querySelector: () => null,
      createElement: () => ({ style: {}, setAttribute: () => {} }),
    },
    addEventListener: (type: string, cb: (ev: unknown) => void) => {
      const arr = listeners.get(type) ?? [];
      arr.push(cb);
      listeners.set(type, arr);
    },
    removeEventListener: (type: string, cb: (ev: unknown) => void) => {
      const arr = listeners.get(type);
      if (arr) {
        listeners.set(type, arr.filter((fn) => fn !== cb));
      }
    },
    dispatchEvent: (ev: { type: string }) => {
      const arr = listeners.get(ev.type) ?? [];
      for (const cb of arr) cb(ev);
      return true;
    },
    postMessage: (data: unknown) => {
      const arr = listeners.get('message') ?? [];
      const ev = { data, source: ctx, origin: targetOrigin };
      for (const cb of arr) cb(ev);
    },
    __emitBinding: emitBinding,
  };
  if (targetId === 'shared1') {
    ctx['SteamClient'] = {
      User: {
        RegisterForCurrentUserChanges: (cb: (u: { strSteamID: string }) => void) => {
          cb({ strSteamID: '76561198055555555' });
          return { unregister: () => {} };
        },
      },
    };
  }
  ctx['window'] = ctx;
  ctx['globalThis'] = ctx;
  vm.createContext(ctx);
  return ctx;
}

function startMockCdpServer(specs: TargetSpec[]) {
  const targets = new Map<string, TargetState>();

  for (const spec of specs) {
    const state: TargetState = {
      spec,
      ctx: {} as Record<string, unknown>,
      bindings: new Set(),
      newDocScripts: new Map(),
      nextDocId: 1,
      evalLog: [],
      reloadCount: 0,
    };
    state.ctx = createTargetContext(spec.id, (name, payload) => {
      state.ws?.send(
        JSON.stringify({
          method: 'Runtime.bindingCalled',
          params: { name, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) },
        }),
      );
    });
    targets.set(spec.id, state);
  }

  let serverPort = 0;
  const server = Bun.serve<{ targetId: string }>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/json/version') {
        return Response.json({ Browser: 'Valve/MockCEF' });
      }
      if (url.pathname === '/json/list') {
        return Response.json(
          Array.from(targets.values()).map((t) => ({
            ...t.spec,
            webSocketDebuggerUrl: `ws://127.0.0.1:${serverPort}/devtools/page/${t.spec.id}`,
          })),
        );
      }
      const m = /^\/devtools\/page\/([^/]+)$/.exec(url.pathname);
      if (m && srv.upgrade(req, { data: { targetId: m[1]! } })) {
        return undefined;
      }
      return new Response('Not found', { status: 404 });
    },
    websocket: {
      open(ws) {
        const st = targets.get(ws.data.targetId);
        if (st) st.ws = ws;
      },
      message(ws, message) {
        const st = targets.get(ws.data.targetId);
        if (!st) return;
        const msg = JSON.parse(String(message)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        const reply = (result: unknown) => {
          ws.send(JSON.stringify({ id: msg.id, result }));
        };

        switch (msg.method) {
          case 'Runtime.enable':
          case 'Page.enable':
            reply({});
            break;
          case 'Runtime.addBinding': {
            const name = String(msg.params?.['name'] ?? '');
            st.bindings.add(name);
            st.ctx[name] = (payload: unknown) => {
              ws.send(
                JSON.stringify({
                  method: 'Runtime.bindingCalled',
                  params: { name, payload: String(payload) },
                }),
              );
            };
            reply({});
            break;
          }
          case 'Page.addScriptToEvaluateOnNewDocument': {
            const id = `doc_${st.nextDocId++}`;
            st.newDocScripts.set(id, String(msg.params?.['source'] ?? ''));
            reply({ identifier: id });
            break;
          }
          case 'Page.removeScriptToEvaluateOnNewDocument': {
            st.newDocScripts.delete(String(msg.params?.['identifier'] ?? ''));
            reply({});
            break;
          }
          case 'Page.reload': {
            st.reloadCount += 1;
            reply({});
            break;
          }
          case 'Runtime.evaluate': {
            const expr = String(msg.params?.['expression'] ?? '');
            st.evalLog.push(expr);
            try {
              const value = vm.runInContext(expr, st.ctx);
              if (msg.params?.['awaitPromise'] && value && typeof (value as Promise<unknown>).then === 'function') {
                (value as Promise<unknown>).then(
                  (resolved) => reply({ result: { value: resolved } }),
                  (err) => reply({ exceptionDetails: { text: String(err) } }),
                );
              } else {
                reply({ result: { value } });
              }
            } catch (err) {
              reply({ exceptionDetails: { text: String(err) } });
            }
            break;
          }
          default:
            reply({});
        }
      },
    },
  });
  serverPort = server.port ?? 0;

  return { server, port: serverPort, targets };
}

describe('SteamBoosterInjector end-to-end over mock CDP', () => {
  test('injects targets in order, routes native & site bridges, hot-reloads new framework version, and cleans up', async () => {
    const dir = makeTmpDir();
    const fwPath = join(dir, 'booster-framework.js');
    const pluginJsPath = join(dir, 'booster-checkout-1.0.0.js');
    const pluginMetaPath = join(dir, 'booster-checkout-1.0.0.meta.json');

    const writeFramework = (version: string) => {
      writeFileSync(
        fwPath,
        `(() => {
          var meta = { version: ${JSON.stringify(version)} };
          var m = globalThis.__SB_PLUGINS_MANIFEST__;
          var pending = new Map();
          var nextId = 1;
          window[m._sec.resolverName] = (id, payload) => {
            const entry = pending.get(id);
            if (entry) { pending.delete(id); entry(payload); }
          };
          window[m._sec.busDispatchName] = (topic, data) => {
            window.__busLog = window.__busLog || [];
            window.__busLog.push({ topic, data });
          };
          window.__fwMeta = meta;
          window.__callBridge = (tok, op, args) => new Promise((res) => {
            const id = nextId++;
            pending.set(id, res);
            window.__sb_native(JSON.stringify({ requestId: id, token: tok, op, args }));
          });
          if (m.contextKind === 'main') {
            window[m._sec.keysActivate] = (key) => ({ ok: true, activatedKey: key });
          }
          window.__sb_internal = { rollbackAll: () => { window.__rolledBack = (window.__rolledBack || 0) + 1; } };
        })();`,
      );
    };

    writeFramework('1.0.4');
    writeFileSync(
      pluginJsPath,
      `(() => {
        var boot = globalThis.__SB_PLUGIN_BOOT__;
        window.__loadedPlugins = window.__loadedPlugins || [];
        window.__loadedPlugins.push(boot);
      })();`,
    );
    writeFileSync(
      pluginMetaPath,
      JSON.stringify({
        id: 'booster-checkout',
        version: '1.0.0',
        apiVersion: 1,
        contextKinds: ['main', 'web'],
        urlPatterns: ['^https://store\\.steampowered\\.com/'],
        grantedCapabilities: ['configs', 'net', 'bus'],
        allowedHosts: ['steambalance.cc'],
        subscribeTopics: ['booster-checkout.*'],
      }),
    );

    const mock = startMockCdpServer([
      { id: 'site1', type: 'page', title: 'SteamBalance', url: 'https://steambalance.cc/orders' },
      { id: 'web1', type: 'webview', title: 'Steam Store', url: 'https://store.steampowered.com/cart/' },
      { id: 'main1', type: 'page', title: 'Steam', url: 'https://steamloopback.host/index.html' },
      { id: 'shared1', type: 'page', title: 'SharedJSContext', url: 'https://steamloopback.host/shared.html' },
    ]);

    const emptyPluginsDir = join(dir, 'empty-plugins');
    mkdirSync(emptyPluginsDir, { recursive: true });
    const receivedFetchHeaders: Array<Record<string, string>> = [];
    const paths = resolveXdgPaths({ SB_DATA_DIR: join(dir, 'data'), SB_CONFIG_DIR: join(dir, 'cfg') });
    const cfg = parseCliArgs(
      [
        '--framework-path', fwPath,
        '--plugins-dir', emptyPluginsDir,
        '--dev-plugin', pluginJsPath,
        '--devtools-port', String(mock.port),
      ],
      {},
    );

    const injector = new SteamBoosterInjector({
      cfg,
      paths,
      execBaseDir: resolve(__dirname, '..'),
      cdpPort: mock.port,
      setupId: '22222222-2222-4222-8222-222222222222',
      injectorVersion: '1.0.4-linux',
      logger: new Logger({ stdout: false }),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const u = String(input);
        if (u.startsWith(`http://127.0.0.1:${mock.port}/`)) {
          return fetch(input, init);
        }
        receivedFetchHeaders.push((init?.headers ?? {}) as Record<string, string>);
        return new Response('{"ok":true}', { status: 200 });
      }) as typeof fetch,
    });

    try {
      await injector.init();
      await injector.syncTargetsOnce();

      const shared = mock.targets.get('shared1')!;
      const main = mock.targets.get('main1')!;
      const web = mock.targets.get('web1')!;
      const site = mock.targets.get('site1')!;

      expect(shared.bindings.has('__sb_native')).toBe(true);
      expect(main.bindings.has('__sb_native')).toBe(true);
      expect(web.bindings.has('__sb_native')).toBe(true);
      expect(web.newDocScripts.size).toBe(1);
      expect(site.newDocScripts.size).toBe(1);

      expect((main.ctx['__fwMeta'] as { version: string }).version).toBe('1.0.4');
      expect((web.ctx['__loadedPlugins'] as Array<{ id: string }>)[0]?.id).toBe('booster-checkout');

      // Invoke net_fetch & config_write/read & bus.publish from web target via __callBridge
      const webBoot = (web.ctx['__loadedPlugins'] as Array<{ token: string }>)[0]!;
      const callBridge = web.ctx['__callBridge'] as (t: string, op: string, args: unknown) => Promise<{ ok: boolean; result?: unknown }>;

      const cfgRes = await callBridge(webBoot.token, 'config_write', { name: 'e2e', data: { hello: 'linux' } });
      expect(cfgRes.ok).toBe(true);
      const readRes = await callBridge(webBoot.token, 'config_read', { name: 'e2e' });
      expect(readRes).toEqual({ ok: true, result: { data: { hello: 'linux' } } });

      const netRes = await callBridge(webBoot.token, 'net_fetch', { url: 'https://steambalance.cc/api/check' });
      expect(netRes.ok).toBe(true);
      expect(receivedFetchHeaders.at(-1)?.['x-booster-framework']).toBe('1.0.4');

      const busRes = await callBridge(webBoot.token, 'bus.publish', { topic: 'booster-checkout.ping', data: { v: 1 } });
      expect(busRes.ok).toBe(true);
      expect(main.ctx['__busLog']).toEqual([{ topic: 'booster-checkout.ping', data: { v: 1 } }]);

      // Exercise site_bridge window.SteamBooster facade & activateKey/getSteamId routing
      const siteFacade = site.ctx['SteamBooster'] as {
        isSteamBooster: boolean;
        version: string;
        platform: string;
        getSteamId: () => Promise<string | null>;
        activateKey: (k: string) => Promise<unknown>;
      };
      expect(siteFacade?.isSteamBooster).toBe(true);
      expect(siteFacade.version).toBe('1.0.4-linux');
      expect(siteFacade.platform).toBe('linux');

      expect(await siteFacade.getSteamId()).toBe('76561198055555555');
      expect(await siteFacade.activateKey('ABCDE-12345-FGHIJ')).toEqual({
        ok: true,
        activatedKey: 'ABCDE-12345-FGHIJ',
      });

      // Hot-reload with bumped framework version and verify net_fetch reflects updated header
      writeFramework('1.0.5');
      await injector.hotReloadAll();
      expect(main.ctx['__rolledBack']).toBe(1);
      expect((main.ctx['__fwMeta'] as { version: string }).version).toBe('1.0.5');
      expect(web.reloadCount).toBe(1);

      const newBoot = (web.ctx['__loadedPlugins'] as Array<{ token: string }>).at(-1)!;
      const callBridgeAfter = web.ctx['__callBridge'] as (t: string, op: string, args: unknown) => Promise<{ ok: boolean }>;
      await callBridgeAfter(newBoot.token, 'net_fetch', { url: 'https://steambalance.cc/api/check2' });
      expect(receivedFetchHeaders.at(-1)?.['x-booster-framework']).toBe('1.0.5');

      await injector.stop();
      expect(main.ctx['__rolledBack']).toBe(2);
      expect(site.ctx['SteamBooster']).toBeUndefined();
    } finally {
      await injector.stop().catch(() => {});
      mock.server.stop(true);
    }
  });
});

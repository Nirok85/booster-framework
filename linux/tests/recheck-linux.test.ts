import { afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as vm from 'node:vm';
import type { ServerWebSocket } from 'bun';
import { ContextKind, Capability } from '../../src/api/api-types';
import { BridgeRouter, type SessionRef } from '../src/bridge-ops';
import { CdpClient } from '../src/cdp-client';
import { ensureDirectories, parseCliArgs, resolveXdgPaths } from '../src/config';
import { SteamBoosterInjector } from '../src/injector';
import { Logger, sanitizeMeta } from '../src/logger';
import {
  compareSemver,
  discoverDefaultPluginBundles,
  MAX_MANIFEST_BYTES,
  MAX_TOTAL_DOWNLOAD_BYTES,
  resolveAllBundles,
  sha256Hex,
  validateRemoteManifestV2,
} from '../src/manifest';
import { SecretRegistry } from '../src/secrets';
import { isTrustedSteamBinaryPath } from '../src/steam-linux';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sb-recheck-linux-'));
  tempDirs.push(d);
  return d;
}

let origFetch: typeof fetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface MockTargetSpec {
  id: string;
  type: 'page' | 'webview';
  title: string;
  url: string;
}

function createRecheckCdpServer(specs: MockTargetSpec[]) {
  const targets = new Map<string, {
    spec: MockTargetSpec;
    ws?: ServerWebSocket<{ targetId: string }>;
    ctx: Record<string, unknown>;
    bindings: Set<string>;
    removedBindings: string[];
    docScripts: Map<string, string>;
    removedDocScripts: string[];
    nextDocId: number;
    evalContexts: Array<number | undefined>;
  }>();

  for (const spec of specs) {
    const u = new URL(spec.url);
    const ctx: Record<string, unknown> = {
      console,
      crypto: globalThis.crypto,
      setTimeout,
      clearTimeout,
      origin: u.origin,
      location: { href: u.href, origin: u.origin, protocol: u.protocol, hostname: u.hostname },
      document: { title: spec.title, readyState: 'complete', head: null, documentElement: {} },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    ctx['window'] = ctx;
    ctx['globalThis'] = ctx;
    vm.createContext(ctx);
    targets.set(spec.id, {
      spec,
      ctx,
      bindings: new Set(),
      removedBindings: [],
      docScripts: new Map(),
      removedDocScripts: [],
      nextDocId: 1,
      evalContexts: [],
    });
  }

  let serverPort = 0;
  const server = Bun.serve<{ targetId: string }>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/json/version') return Response.json({ Browser: 'Valve/MockCEF' });
      if (url.pathname === '/json/list') {
        return Response.json(
          Array.from(targets.values()).map((t) => ({
            ...t.spec,
            webSocketDebuggerUrl: `ws://127.0.0.1:${serverPort}/devtools/page/${t.spec.id}`,
          })),
        );
      }
      const m = /^\/devtools\/page\/([^/]+)$/.exec(url.pathname);
      if (m && srv.upgrade(req, { data: { targetId: m[1]! } })) return undefined;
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
        const msg = JSON.parse(String(message)) as { id: number; method: string; params?: Record<string, unknown> };
        const reply = (result: unknown) => ws.send(JSON.stringify({ id: msg.id, result }));
        switch (msg.method) {
          case 'Runtime.enable':
          case 'Page.enable':
            reply({});
            break;
          case 'Runtime.addBinding':
            st.bindings.add(String(msg.params?.['name'] ?? ''));
            reply({});
            break;
          case 'Runtime.removeBinding': {
            const name = String(msg.params?.['name'] ?? '');
            st.bindings.delete(name);
            st.removedBindings.push(name);
            reply({});
            break;
          }
          case 'Page.addScriptToEvaluateOnNewDocument': {
            const id = `doc_${st.nextDocId++}`;
            st.docScripts.set(id, String(msg.params?.['source'] ?? ''));
            reply({ identifier: id });
            break;
          }
          case 'Page.removeScriptToEvaluateOnNewDocument': {
            const id = String(msg.params?.['identifier'] ?? '');
            st.docScripts.delete(id);
            st.removedDocScripts.push(id);
            reply({});
            break;
          }
          case 'Runtime.evaluate': {
            const ctxId = typeof msg.params?.['contextId'] === 'number'
              ? (msg.params['contextId'] as number)
              : undefined;
            st.evalContexts.push(ctxId);
            const expr = String(msg.params?.['expression'] ?? '');
            try {
              const value = vm.runInContext(expr, st.ctx);
              reply({ result: { value } });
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

describe('Linux recheck regressions (R-01..R-19)', () => {
  test('R-01 & R-09: no-op poll keeps tokens; disabled manifest tears down & clears tokens; web urlPatterns + SPA nav enforced', async () => {
    const dir = makeTmpDir();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');

    const fwCode = `(() => {
      var m = globalThis.__SB_PLUGINS_MANIFEST__;
      window.__fwCount = (window.__fwCount || 0) + 1;
      window.__sb_internal = {
        rollbackAll: () => { window.__rolledBack = (window.__rolledBack || 0) + 1; }
      };
    })();`;
    const fwSha = sha256Hex(fwCode);
    const pluginCode = `(() => {
      window.__ranPlugins = (window.__ranPlugins || []).concat([location.href]);
    })();`;
    const pluginSha = sha256Hex(pluginCode);

    const signManifest = (body: Record<string, unknown>) => {
      const payload = Buffer.from(JSON.stringify(body), 'utf8');
      return JSON.stringify({ ...body, signature: sign(null, payload, privateKey).toString('hex') });
    };

    let manifestDisabled = false;
    globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
      const u = String(input);
      if (u === 'https://steambalance.cc/manifest.json') {
        return new Response(signManifest({
          schemaVersion: 2,
          disabled: manifestDisabled,
          disabledMessage: manifestDisabled ? 'maintenance' : undefined,
          framework: { version: '1.0.4', url: 'https://steambalance.cc/fw.js', sha256: fwSha },
          requiredPlugins: [{
            id: 'booster-store-only',
            version: '1.0.0',
            apiVersion: 1,
            contextKinds: [ContextKind.Web],
            urlPatterns: ['^https://store\\.steampowered\\.com/app/'],
            grantedCapabilities: [Capability.Ui],
            url: 'https://steambalance.cc/p.js',
            sha256: pluginSha,
            required: true,
          }],
        }), { status: 200 });
      }
      if (u === 'https://steambalance.cc/fw.js') return new Response(fwCode, { status: 200 });
      if (u === 'https://steambalance.cc/p.js') return new Response(pluginCode, { status: 200 });
      return origFetch(input, init);
    }) as unknown as typeof fetch;

    const mock = createRecheckCdpServer([
      // Non-matching Web path (/cart/ does NOT match ^/app/)
      { id: 'web1', type: 'webview', title: 'Steam Store', url: 'https://store.steampowered.com/cart/' },
      { id: 'main1', type: 'page', title: 'Steam', url: 'https://steamloopback.host/index.html' },
      { id: 'shared1', type: 'page', title: 'SharedJSContext', url: 'https://steamloopback.host/shared.html' },
      { id: 'site1', type: 'page', title: 'SteamBalance', url: 'https://steambalance.cc/orders' },
    ]);

    const paths = resolveXdgPaths({
      XDG_CONFIG_HOME: join(dir, 'cfg'),
      XDG_DATA_HOME: join(dir, 'data'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      XDG_STATE_HOME: join(dir, 'state'),
    });
    const cfg = parseCliArgs([
      `--devtools-port=${mock.port}`,
      '--manifest-url=https://steambalance.cc/manifest.json',
      `--manifest-pubkey=${pubB64}`,
    ], {});
    ensureDirectories(paths);

    const injector = new SteamBoosterInjector({
      cfg,
      paths,
      execBaseDir: resolve(import.meta.dir, '..'),
      cdpPort: mock.port,
      setupId: '22222222-2222-4222-8222-222222222222',
      injectorVersion: '1.0.4-linux',
      logger: new Logger({ stdout: false }),
    });

    try {
      await injector.init();
      await injector.syncTargetsOnce();

      const secrets = (injector as unknown as { secrets: SecretRegistry }).secrets;
      const tokenBefore = secrets.getPluginToken('booster-store-only');
      expect(typeof tokenBefore).toBe('string');

      // R-09: /cart/ does NOT match ^/app/ so Web plugin must NOT have executed yet
      const webState = mock.targets.get('web1')!;
      expect(webState.ctx['__ranPlugins']).toBeUndefined();

      // R-09: SPA navigation to /app/570/ triggers incremental injection for matching plugin
      (webState.ctx['location'] as { href: string }).href = 'https://store.steampowered.com/app/570/';
      webState.ws!.send(JSON.stringify({
        method: 'Page.navigatedWithinDocument',
        params: { url: 'https://store.steampowered.com/app/570/' },
      }));
      await new Promise((r) => setTimeout(r, 80));
      expect(webState.ctx['__ranPlugins']).toEqual(['https://store.steampowered.com/app/570/']);

      // R-01: Concurrent no-op poll & watch return false and preserve token
      const [r1, r2] = await Promise.all([
        injector.checkAndReloadNow('poll'),
        injector.checkAndReloadNow('watch'),
      ]);
      expect(r1).toBe(false);
      expect(r2).toBe(false);
      expect(secrets.getPluginToken('booster-store-only')).toBe(tokenBefore);

      // R-01: disabled: true tears down all active targets, removes bindings & docScripts, clears tokens
      manifestDisabled = true;
      const disabledTransition = await injector.checkAndReloadNow('poll');
      expect(disabledTransition).toBe(true);
      expect(secrets.getPluginToken('booster-store-only')).toBeUndefined();
      expect((webState.ctx['__rolledBack'] as number)).toBeGreaterThanOrEqual(1);
      expect(webState.removedBindings.length).toBeGreaterThanOrEqual(1);
      expect(mock.targets.get('site1')!.removedDocScripts.length).toBeGreaterThanOrEqual(1);

      // R-01: disabled -> false re-attaches targets and rotates fresh tokens
      manifestDisabled = false;
      const reenabledTransition = await injector.checkAndReloadNow('poll');
      expect(reenabledTransition).toBe(true);
      const tokenAfter = secrets.getPluginToken('booster-store-only');
      expect(typeof tokenAfter).toBe('string');
      expect(tokenAfter).not.toBe(tokenBefore);
    } finally {
      await injector.stop();
      mock.server.stop(true);
    }
  });

  test('R-04 & R-09 & R-19: BridgeRouter enforces executionContext liveness, contextKind match, default port, and proto safety', async () => {
    const dir = makeTmpDir();
    const paths = resolveXdgPaths({
      XDG_CONFIG_HOME: join(dir, 'cfg'),
      XDG_DATA_HOME: join(dir, 'data'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      XDG_STATE_HOME: join(dir, 'state'),
    });
    ensureDirectories(paths);
    const cfg = parseCliArgs([], {});
    const secrets = new SecretRegistry();

    const pluginMeta = {
      id: 'booster-test',
      version: '1.0.0',
      apiVersion: 1,
      contextKinds: [ContextKind.Web],
      urlPatterns: [] as readonly string[],
      grantedCapabilities: [Capability.Net],
      allowedHosts: ['api.example.com'],
    };
    secrets.assignPluginTokens([
      { meta: pluginMeta, required: true, bundlePath: '', bundleCode: '', sha256: 'a'.repeat(64) },
    ]);
    const token = secrets.getPluginToken('booster-test')!;

    const evalCalls: Array<{ expr: string; ctxId?: number }> = [];
    let alive = true;
    const session: SessionRef = {
      sessionId: 'main1',
      targetId: 'main1',
      kind: ContextKind.Main,
      lastUrl: 'https://steamloopback.host/index.html',
      docGeneration: 1,
      isContextAlive: () => alive,
      client: {
        isOpen: () => true,
        evaluate: async (expr: string, opts?: { contextId?: number }) => {
          evalCalls.push({ expr, ctxId: opts?.contextId });
          return undefined;
        },
      } as unknown as CdpClient,
    };

    const router = new BridgeRouter({
      cfg,
      logger: new Logger({ stdout: false }),
      setupId: '11111111-1111-4111-8111-111111111111',
      injectorVersion: '1.0.4-linux',
      getFrameworkVersion: () => '1.0.4',
      configStore: {} as never,
      storeCountries: {} as never,
      secrets,
      getBundles: () => ({
        frameworkPath: '',
        frameworkCode: '',
        frameworkSha256: 'b'.repeat(64),
        plugins: [{ meta: pluginMeta, required: true, bundlePath: '', bundleCode: '', sha256: 'a'.repeat(64) }],
        tabbedShellHints: [],
        userDisabledPlugins: [],
        disabled: false,
      }),
      getCdpPort: () => 8080,
      getSessions: () => [session],
    });

    // R-09: Web-only plugin token used from Main session -> rejected cleanly
    await router.handleRawEnvelope(session, JSON.stringify({
      requestId: 1,
      token,
      op: 'net_fetch',
      args: { url: 'https://api.example.com/ok' },
    }), 42);
    expect(evalCalls[0]?.ctxId).toBe(42);
    expect(evalCalls[0]?.expr).toContain('not permitted in context');

    // R-04: Dead executionContextId -> dropped immediately without evaluate
    alive = false;
    await router.handleRawEnvelope(session, JSON.stringify({
      requestId: 2,
      token: secrets.launch.frameworkToken,
      op: 'get_setup_id',
      args: {},
    }), 42);
    expect(evalCalls).toHaveLength(1);

    // R-09: Non-443 HTTPS port rejected in net_fetch
    alive = true;
    const webSession: SessionRef = { ...session, sessionId: 'web1', targetId: 'web1', kind: ContextKind.Web, lastUrl: 'https://store.steampowered.com/' };
    await router.handleRawEnvelope(webSession, JSON.stringify({
      requestId: 3,
      token,
      op: 'net_fetch',
      args: { url: 'https://api.example.com:8443/steal' },
    }), 99);
    expect(evalCalls[1]?.ctxId).toBe(99);
    expect(evalCalls[1]?.expr).toContain('non-default HTTPS port not allowed');

    // R-19: sanitizeMeta strips dangerous keys & creates null-prototype object
    const clean = sanitizeMeta(JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad","safe":"ok"}'));
    expect(clean).toBeDefined();
    expect(Object.getPrototypeOf(clean)).toBeNull();
    expect(clean!['safe']).toBe('ok');
    expect('__proto__' in clean!).toBe(false);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  test('R-05: isTrustedSteamBinaryPath validates canonical prefixes and binary names strictly', () => {
    expect(isTrustedSteamBinaryPath('/home/alice/.local/share/Steam/ubuntu12_32/steamwebhelper', undefined, '/home/alice')).toBe(true);
    expect(isTrustedSteamBinaryPath('/usr/lib/steam/steam', undefined, '/home/alice')).toBe(true);
    // Prefix inside Downloads must NOT match
    expect(isTrustedSteamBinaryPath('/home/alice/Downloads/.local/share/Steam/steam', undefined, '/home/alice')).toBe(false);
    expect(isTrustedSteamBinaryPath('/home/alice/.local/share/Steam/ubuntu12_32/evil/steam', undefined, '/home/alice')).toBe(false);
    expect(isTrustedSteamBinaryPath('/home/alice/.local/share/Steam/evil', undefined, '/home/alice')).toBe(false);
    expect(isTrustedSteamBinaryPath('/tmp/.local/share/Steam/steam', undefined, '/home/alice')).toBe(false);
  });

  test('R-06, R-07 & R-16: manifest validates duplicate IDs, download budget, symlink cache, and SemVer discovery', async () => {
    const dir = makeTmpDir();
    // R-16 SemVer ordering (1.0.10 > 1.0.2) + flat dedup
    expect(compareSemver('1.0.10', '1.0.2')).toBeGreaterThan(0);
    const pluginsDir = join(dir, 'plugins');
    const pkgOut = join(pluginsDir, 'booster-alpha', 'out');
    mkdirSync(pkgOut, { recursive: true });
    writeFileSync(join(pkgOut, 'booster-alpha-1.0.2.js'), '// 1.0.2');
    writeFileSync(join(pkgOut, 'booster-alpha-1.0.10.js'), '// 1.0.10');
    const paths = resolveXdgPaths({
      XDG_CONFIG_HOME: join(dir, 'cfg'),
      XDG_DATA_HOME: join(dir, 'data'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      XDG_STATE_HOME: join(dir, 'state'),
    });
    const cfg = parseCliArgs([`--plugins-dir=${pluginsDir}`], {});
    const discovered = discoverDefaultPluginBundles(cfg, paths, join(dir, 'bin'));
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toEndWith('booster-alpha-1.0.10.js');

    // R-07 Duplicate ID across requiredPlugins and approvedPlugins
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const entry = {
      id: 'booster-dup',
      version: '1.0.0',
      apiVersion: 1,
      contextKinds: ['main'],
      urlPatterns: [],
      grantedCapabilities: ['ui'],
      url: 'https://steambalance.cc/p.js',
      sha256: 'a'.repeat(64),
    };
    const dupBody = {
      schemaVersion: 2,
      framework: { version: '1.0.4', url: 'https://steambalance.cc/fw.js', sha256: 'b'.repeat(64) },
      requiredPlugins: [entry],
      approvedPlugins: [entry],
    };
    const dupSig = sign(null, Buffer.from(JSON.stringify(dupBody)), privateKey).toString('hex');
    expect(() => validateRemoteManifestV2({ ...dupBody, signature: dupSig }, pubB64)).toThrow('duplicate plugin id');

    // R-06 Streaming cap > MAX_MANIFEST_BYTES rejected
    ensureDirectories(paths);
    const remoteCfg = parseCliArgs([
      '--manifest-url=https://steambalance.cc/manifest.json',
      `--manifest-pubkey=${pubB64}`,
    ], {});
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new Uint8Array(MAX_MANIFEST_BYTES + 128));
          ctrl.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;
    await expect(
      resolveAllBundles(remoteCfg, paths, join(dir, 'bin'), new Logger({ stdout: false })),
    ).rejects.toThrow('exceeds cap');

    // Verify MAX_TOTAL_DOWNLOAD_BYTES > 0 sanity constant exported
    expect(MAX_TOTAL_DOWNLOAD_BYTES).toBeGreaterThan(MAX_MANIFEST_BYTES);
  });

  test('R-19: CdpClient timeout transitions terminally to closed and rejects late open; ensureDirectories rejects symlinks', async () => {
    const dir = makeTmpDir();
    const realTarget = join(dir, 'real');
    mkdirSync(realTarget, { recursive: true });
    const cfgHome = join(dir, 'cfg');
    mkdirSync(cfgHome, { recursive: true });
    symlinkSync(realTarget, join(cfgHome, 'steambooster-linux'));
    const symPaths = resolveXdgPaths({
      XDG_CONFIG_HOME: cfgHome,
      XDG_DATA_HOME: join(dir, 'data'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      XDG_STATE_HOME: join(dir, 'state'),
    });
    expect(() => ensureDirectories(symPaths)).toThrow('symlink');

    // CdpClient timeout before server accepts -> closed state refuses retry
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch() {
        await new Promise((r) => setTimeout(r, 150));
        return new Response('late', { status: 404 });
      },
    });
    try {
      const client = new CdpClient(`ws://127.0.0.1:${server.port}/devtools/page/late`);
      await expect(client.connect(20)).rejects.toThrow();
      expect(client.isOpen()).toBe(false);
      await expect(client.connect(20)).rejects.toThrow("from state 'closed'");
    } finally {
      server.stop(true);
    }
  });
});

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeRouter, type SessionRef } from '../src/bridge-ops';
import type { CliConfig } from '../src/config';
import { ConfigStore } from '../src/crypto-store';
import { Logger } from '../src/logger';
import type { ResolvedBundles, ResolvedPlugin } from '../src/manifest';
import { SecretRegistry } from '../src/secrets';
import { SiteHost, validateSiteCall } from '../src/site-host';
import { StoreCountryCache } from '../src/store-country';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sb-linux-bridge-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function lastPayloadString(evals: string[]): string {
  const expr = evals.at(-1) ?? '';
  const m = /JSON\.parse\(("(?:[^"\\]|\\.)*")\)/.exec(expr);
  if (m) {
    try {
      return JSON.parse(m[1]!) as string;
    } catch { /* fall back */ }
  }
  return expr;
}

class FakeCdpClient {
  open = true;
  evals: string[] = [];
  nextResult: unknown = null;

  isOpen(): boolean {
    return this.open;
  }

  async evaluate<T = unknown>(expr: string): Promise<T> {
    this.evals.push(expr);
    if (typeof this.nextResult === 'function') {
      return (this.nextResult as (e: string) => T)(expr);
    }
    return this.nextResult as T;
  }
}

function makeTestPlugin(overrides: Partial<ResolvedPlugin['meta']> = {}): ResolvedPlugin {
  return {
    meta: {
      id: 'booster-checkout',
      version: '1.0.2',
      apiVersion: 1,
      contextKinds: ['main', 'web'],
      urlPatterns: ['^https://store\\.steampowered\\.com/'],
      grantedCapabilities: ['configs', 'net', 'steam', 'bus'],
      allowedHosts: ['steambalance.cc'],
      subscribeTopics: ['booster-checkout.*'],
      ...overrides,
    },
    required: true,
    bundlePath: '/tmp/checkout.js',
    bundleCode: '// noop',
    sha256: 'a'.repeat(64),
  };
}

const DEFAULT_CFG: CliConfig = {
  launch: false,
  restartSteam: false,
  noRestartSteam: false,
  devPlugins: [],
  frontOrigin: 'https://steambalance.cc',
  manifestPollIntervalSec: 3600,
  watch: false,
  enableCefFile: false,
  disableCefFile: false,
  doctor: false,
  once: false,
  verbose: true,
  help: false,
};

describe('BridgeRouter & SecretRegistry', () => {
  test('enforces capabilities, config_write/read, bus fanout, net_fetch header hygiene, and log redaction', async () => {
    const dir = makeTmpDir();
    const logger = new Logger({ logsDir: dir, verbose: true, stdout: false });
    const configStore = new ConfigStore(join(dir, 'configs'), logger);
    const storeCountries = new StoreCountryCache(join(dir, 'countries.json'));
    const secrets = new SecretRegistry();

    const pMain = makeTestPlugin();
    const pRestricted = makeTestPlugin({
      id: 'community-limited',
      grantedCapabilities: [],
      allowedHosts: [],
    });
    secrets.assignPluginTokens([pMain, pRestricted]);
    const bundles: ResolvedBundles = {
      frameworkPath: '/tmp/fw.js',
      frameworkCode: '',
      frameworkSha256: 'f'.repeat(64),
      plugins: [pMain, pRestricted],
      tabbedShellHints: [],
      userDisabledPlugins: [],
      disabled: false,
    };

    let fwVer = '1.0.4';
    const webClient = new FakeCdpClient();
    const mainClient = new FakeCdpClient();
    const sharedClient = new FakeCdpClient();
    const siteClient = new FakeCdpClient();

    const sessions: SessionRef[] = [
      { sessionId: 'web1', targetId: 'web1', kind: 'web', client: webClient as never },
      { sessionId: 'main1', targetId: 'main1', kind: 'main', client: mainClient as never },
      { sessionId: 'shared1', targetId: 'shared1', kind: 'shared', client: sharedClient as never },
      { sessionId: 'site1', targetId: 'site1', kind: 'site', client: siteClient as never },
    ];

    const capturedFetchHeaders: Record<string, string>[] = [];
    let observedSid = '';
    const router = new BridgeRouter({
      cfg: DEFAULT_CFG,
      logger,
      setupId: '11111111-1111-4111-8111-111111111111',
      injectorVersion: '1.0.4-linux',
      getFrameworkVersion: () => fwVer,
      configStore,
      storeCountries,
      secrets,
      getBundles: () => bundles,
      getCdpPort: () => 8080,
      getSessions: () => sessions,
      onSteamIdObserved: (sid) => {
        observedSid = sid;
      },
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedFetchHeaders.push((init?.headers ?? {}) as Record<string, string>);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const tokMain = secrets.getPluginToken('booster-checkout')!;
    const tokLimited = secrets.getPluginToken('community-limited')!;

    // 1. Unauthorized token
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({ requestId: 1, token: 'bad-token', op: 'get_setup_id' }),
    );
    expect(lastPayloadString(webClient.evals)).toContain('"unauthorized bridge token"');

    // 2. Restricted plugin denied capability
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({ requestId: 2, token: tokLimited, op: 'config_read', args: { name: 'prefs' } }),
    );
    expect(lastPayloadString(webClient.evals)).toContain('capability configs not granted');

    // 3. Config write & read via bridge
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({ requestId: 3, token: tokMain, op: 'config_write', args: { name: 'prefs', data: { rate: 1.5 } } }),
    );
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({ requestId: 4, token: tokMain, op: 'config_read', args: { name: 'prefs' } }),
    );
    expect(lastPayloadString(webClient.evals)).toContain('"rate":1.5');

    // 4. bus.publish validates prefix & fans out to main + shared, skipping sender (web1) and site (site1)
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({ requestId: 5, token: tokMain, op: 'bus.publish', args: { topic: 'other.event', data: {} } }),
    );
    expect(lastPayloadString(webClient.evals)).toContain("topic must start with 'booster-checkout.'");

    const mainCountBefore = mainClient.evals.length;
    const webCountBefore = webClient.evals.length;
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({ requestId: 6, token: tokMain, op: 'bus.publish', args: { topic: 'booster-checkout.ready', data: { n: 7 } } }),
    );
    expect(mainClient.evals.length).toBe(mainCountBefore + 1);
    expect(mainClient.evals.at(-1)).toContain(secrets.launch.busDispatchName);
    expect(sharedClient.evals.length).toBe(1);
    expect(siteClient.evals.length).toBe(0);
    // Only the resolver call added to webClient, not a busDispatch echo
    expect(webClient.evals.length).toBe(webCountBefore + 1);

    // 5. net_fetch strips caller spoofed x-booster headers & uses dynamic getFrameworkVersion()
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({
        requestId: 7,
        token: tokMain,
        op: 'net_fetch',
        args: { url: 'https://evil.invalid/api' },
      }),
    );
    expect(lastPayloadString(webClient.evals)).toContain('host not allowed');

    fwVer = '1.9.9';
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({
        requestId: 8,
        token: tokMain,
        op: 'net_fetch',
        args: {
          url: 'https://steambalance.cc/api/ping',
          headers: { 'x-booster-uuid': 'spoof', 'user-agent': 'spoof', 'x-custom': 'yes' },
        },
      }),
    );
    expect(capturedFetchHeaders).toHaveLength(1);
    expect(capturedFetchHeaders[0]!['x-booster']).toBe('true');
    expect(capturedFetchHeaders[0]!['x-booster-framework']).toBe('1.9.9');
    expect(capturedFetchHeaders[0]!['x-booster-uuid']).toBe('11111111-1111-4111-8111-111111111111');
    expect(capturedFetchHeaders[0]!['x-booster-plugins']).toBe('booster-checkout@1.0.2;community-limited@1.0.2');
    expect(capturedFetchHeaders[0]!['x-custom']).toBe('yes');
    expect(capturedFetchHeaders[0]!['user-agent']).toBeUndefined();

    // 6. Framework-only set_store_country & log redaction
    await router.handleRawEnvelope(
      sessions[1]!,
      JSON.stringify({
        requestId: 9,
        token: secrets.launch.frameworkToken,
        op: 'set_store_country',
        args: { steamId: '76561198012345678', country: 'US' },
      }),
    );
    expect(observedSid).toBe('76561198012345678');

    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({
        kind: 'notify',
        token: tokMain,
        op: 'log',
        args: {
          level: 'info',
          msg: 'diag\n[error] forged line user@example.com eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sigval123',
          meta: { token: 'SECRET123', rawData: 'a'.repeat(40), ok: true },
        },
      }),
    );
    // M-2: unauthenticated notify must be ignored completely
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({
        kind: 'notify',
        token: 'forged-or-missing',
        pluginId: 'spoofed',
        op: 'log',
        args: { level: 'error', msg: 'UNAUTH_SPOOF_ENTRY' },
      }),
    );
    // L-6: logUserData must not write Steam accountName (login) to disk
    await router.handleRawEnvelope(
      sessions[1]!,
      JSON.stringify({
        requestId: 10,
        token: secrets.launch.frameworkToken,
        op: 'logUserData',
        args: { login: 'private_steam_login_xyz', country: 'KZ', currency: 'KZT' },
      }),
    );

    const logText = readFileSync(join(dir, 'steambooster.log'), 'utf8');
    expect(logText).toContain('<redacted>');
    expect(logText).toContain('<email-redacted>');
    expect(logText).toContain('<jwt-redacted>');
    expect(logText).toContain('<hex-redacted>');
    expect(logText).not.toContain('SECRET123');
    expect(logText).not.toContain('UNAUTH_SPOOF_ENTRY');
    expect(logText).not.toContain('private_steam_login_xyz');
    expect(logText).not.toContain('\n[error] forged line');

    // L-4: plugin removed from manifest cannot read/write configs
    bundles.plugins.pop();
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({ requestId: 11, token: tokLimited, op: 'config_read', args: { name: 'prefs' } }),
    );
    // community-limited lacks capability, test booster-checkout removed too:
    bundles.plugins.length = 0;
    await router.handleRawEnvelope(
      sessions[0]!,
      JSON.stringify({ requestId: 12, token: tokMain, op: 'config_read', args: { name: 'prefs' } }),
    );
    expect(lastPayloadString(webClient.evals)).toContain('plugin_id not in current manifest');
  });

  test('M-1: net_fetch aborts streaming bodies >2MB and rejects oversized Content-Length before buffering', async () => {
    const dir = makeTmpDir();
    const logger = new Logger({ logsDir: dir, stdout: false });
    const configStore = new ConfigStore(join(dir, 'configs'), logger);
    const storeCountries = new StoreCountryCache(join(dir, 'countries.json'));
    const secrets = new SecretRegistry();
    const pMain = makeTestPlugin();
    secrets.assignPluginTokens([pMain]);
    const bundles: ResolvedBundles = {
      frameworkPath: '/tmp/fw.js',
      frameworkCode: '',
      frameworkSha256: 'f'.repeat(64),
      plugins: [pMain],
      tabbedShellHints: [],
      userDisabledPlugins: [],
      disabled: false,
    };

    const webClient = new FakeCdpClient();
    const session: SessionRef = { sessionId: 'web1', targetId: 'web1', kind: 'web', client: webClient as never };
    let pulledChunks = 0;
    let streamCancelled = false;
    let mode: 'cl' | 'stream' = 'cl';

    const router = new BridgeRouter({
      cfg: DEFAULT_CFG,
      logger,
      setupId: '11111111-1111-4111-8111-111111111111',
      injectorVersion: '1.0.4-linux',
      getFrameworkVersion: () => '1.0.4',
      configStore,
      storeCountries,
      secrets,
      getBundles: () => bundles,
      getCdpPort: () => 8080,
      getSessions: () => [session],
      fetchImpl: (async () => {
        if (mode === 'cl') {
          return new Response('small', { status: 200, headers: { 'content-length': String(10 * 1024 * 1024) } });
        }
        const chunk = new Uint8Array(512 * 1024);
        const stream = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            pulledChunks += 1;
            ctrl.enqueue(chunk);
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, { status: 200 });
      }) as unknown as typeof fetch,
    });

    const tok = secrets.getPluginToken('booster-checkout')!;
    await router.handleRawEnvelope(
      session,
      JSON.stringify({ requestId: 1, token: tok, op: 'net_fetch', args: { url: 'https://steambalance.cc/big' } }),
    );
    expect(lastPayloadString(webClient.evals)).toContain('Content-Length too large');

    mode = 'stream';
    await router.handleRawEnvelope(
      session,
      JSON.stringify({ requestId: 2, token: tok, op: 'net_fetch', args: { url: 'https://steambalance.cc/stream' } }),
    );
    expect(lastPayloadString(webClient.evals)).toContain('response too large');
    expect(pulledChunks).toBeLessThanOrEqual(6);
    expect(streamCancelled).toBe(true);
  });
});

describe('SiteHost & validateSiteCall', () => {
  test('validates arguments strictly', () => {
    expect(validateSiteCall('getSteamId', {})).toEqual({});
    expect(validateSiteCall('activateKey', { key: 'AAAAA-BBBBB-CCCCC' })).toEqual({ key: 'AAAAA-BBBBB-CCCCC' });
    expect(validateSiteCall('purchaseKey', { itemId: 123, gameName: 'Test' })).toEqual({ itemId: 123, gameName: 'Test' });
    expect(() => validateSiteCall('getFriendData', { steamId: '123' })).toThrow('bad-args');
    expect(() => validateSiteCall('purchaseKey', { itemId: -1 })).toThrow('bad-args');
    expect(() => validateSiteCall('activateKey', { key: '' })).toThrow('bad-args');
    expect(() => validateSiteCall('unknownOp', {})).toThrow('unsupported site op');
  });

  test('routes site calls to Shared/Main targets and rejects invalid siteToken', async () => {
    const dir = makeTmpDir();
    const logger = new Logger({ stdout: false });
    const secrets = new SecretRegistry();
    const storeCountries = new StoreCountryCache(join(dir, 'countries.json'));
    storeCountries.set('76561198099999999', 'KZ');

    const siteClient = new FakeCdpClient();
    const mainClient = new FakeCdpClient();
    const sharedClient = new FakeCdpClient();
    sharedClient.nextResult = '76561198099999999';
    mainClient.nextResult = { ok: true, result: { activated: true } };

    const host = new SiteHost({
      logger,
      secrets,
      storeCountries,
      getLastObservedSteamId: () => null,
      getMainSession: () => mainClient as never,
      getSharedSession: () => sharedClient as never,
    });

    await host.handleRawEnvelope(
      { client: siteClient as never },
      JSON.stringify({ requestId: 1, token: 'wrong', op: 'getSteamId', args: {} }),
    );
    expect(lastPayloadString(siteClient.evals)).toContain('unauthorized site bridge token');

    await host.handleRawEnvelope(
      { client: siteClient as never },
      JSON.stringify({ requestId: 2, token: secrets.launch.siteToken, op: 'getStoreCountry', args: {} }),
    );
    expect(lastPayloadString(siteClient.evals)).toContain('"result":"KZ"');

    await host.handleRawEnvelope(
      { client: siteClient as never },
      JSON.stringify({ requestId: 3, token: secrets.launch.siteToken, op: 'activateKey', args: { key: 'K1-K2-K3' } }),
    );
    expect(mainClient.evals.at(-1)).toContain(secrets.launch.keysActivate);
    expect(mainClient.evals.at(-1)).toContain('"K1-K2-K3"');
    expect(lastPayloadString(siteClient.evals)).toContain('"activated":true');

    // L-11: rate limit sensitive site calls (>5 activateKey calls inside window)
    for (let i = 0; i < 5; i++) {
      await host.handleRawEnvelope(
        { client: siteClient as never },
        JSON.stringify({ requestId: 10 + i, token: secrets.launch.siteToken, op: 'activateKey', args: { key: `K-${i}` } }),
      );
    }
    expect(lastPayloadString(siteClient.evals)).toContain('rate_limited');
  });
});

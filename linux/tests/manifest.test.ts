import { afterEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveXdgPaths } from '../src/config';
import { Logger } from '../src/logger';
import {
  loadLocalPluginBundle,
  resolveAllBundles,
  sha256Hex,
  validateRemoteManifestV2,
} from '../src/manifest';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sb-linux-man-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const VALID_META = {
  id: 'booster-checkout',
  version: '1.2.3',
  apiVersion: 1,
  contextKinds: ['main', 'web'],
  urlPatterns: ['^https://store\\.steampowered\\.com/cart'],
  grantedCapabilities: ['configs', 'net', 'bus'],
  allowedHosts: ['steambalance.cc'],
  subscribeTopics: ['booster-checkout.*'],
};

describe('manifest & local bundles', () => {
  test('loadLocalPluginBundle validates sidecar .meta.json & hashes code', () => {
    const dir = makeTmpDir();
    const jsPath = join(dir, 'booster-checkout-1.2.3.js');
    const metaPath = join(dir, 'booster-checkout-1.2.3.meta.json');
    const code = '/* plugin */ console.log(1);';
    writeFileSync(jsPath, code);
    writeFileSync(metaPath, JSON.stringify(VALID_META));

    const loaded = loadLocalPluginBundle(jsPath);
    expect(loaded.meta.id).toBe('booster-checkout');
    expect(loaded.required).toBe(true);
    expect(loaded.bundleCode).toBe(code);
    expect(loaded.sha256).toBe(sha256Hex(code));
  });

  test('loadLocalPluginBundle rejects missing meta, bad apiVersion, and invalid urlPattern regex', () => {
    const dir = makeTmpDir();
    const jsPath = join(dir, 'bad.js');
    writeFileSync(jsPath, '// no meta');
    expect(() => loadLocalPluginBundle(jsPath)).toThrow(/Sidecar/);

    writeFileSync(join(dir, 'bad.meta.json'), JSON.stringify({ ...VALID_META, apiVersion: 99 }));
    expect(() => loadLocalPluginBundle(jsPath)).toThrow(/apiVersion/);

    writeFileSync(join(dir, 'bad.meta.json'), JSON.stringify({ ...VALID_META, urlPatterns: ['[unclosed'] }));
    expect(() => loadLocalPluginBundle(jsPath)).toThrow(/urlPattern/);
  });

  test('validateRemoteManifestV2 verifies Ed25519 signature and rejects tampering or namespace spoofing', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
    const rawPub32Hex = spkiDer.subarray(spkiDer.length - 32).toString('hex');

    const unsigned = {
      schemaVersion: 2,
      framework: {
        version: '1.0.4',
        url: 'https://cdn.example.test/fw.js',
        sha256: 'a'.repeat(64),
      },
      requiredPlugins: [
        {
          ...VALID_META,
          url: 'https://cdn.example.test/checkout.js',
          sha256: 'b'.repeat(64),
        },
      ],
      approvedPlugins: [
        {
          ...VALID_META,
          id: 'community-helper',
          url: 'https://cdn.example.test/helper.js',
          sha256: 'c'.repeat(64),
        },
      ],
    };

    const sig = sign(null, Buffer.from(JSON.stringify(unsigned), 'utf8'), privateKey).toString('hex');
    const signed = { ...unsigned, signature: sig };

    expect(() => validateRemoteManifestV2(signed, '')).toThrow(/required/);
    expect(validateRemoteManifestV2(signed, rawPub32Hex, { allowedHosts: ['cdn.example.test'] }).schemaVersion).toBe(2);

    const badHost = {
      ...unsigned,
      framework: { ...unsigned.framework, url: 'https://evil.invalid/fw.js' },
    };
    const badHostSigned = {
      ...badHost,
      signature: sign(null, Buffer.from(JSON.stringify(badHost), 'utf8'), privateKey).toString('hex'),
    };
    expect(() => validateRemoteManifestV2(badHostSigned, rawPub32Hex)).toThrow(/allowlist/);

    const badHints = {
      ...unsigned,
      tabbedShellHints: ['.ok', 'div { background: url(https://evil) }'],
    };
    const badHintsSigned = {
      ...badHints,
      signature: sign(null, Buffer.from(JSON.stringify(badHints), 'utf8'), privateKey).toString('hex'),
    };
    expect(() => validateRemoteManifestV2(badHintsSigned, rawPub32Hex, { allowedHosts: ['cdn.example.test'] })).toThrow(/tabbedShellHints/);

    const tampered = {
      ...signed,
      framework: { ...signed.framework, version: '9.9.9' },
    };
    expect(() => validateRemoteManifestV2(tampered, rawPub32Hex, { allowedHosts: ['cdn.example.test'] })).toThrow(/signature verify failed/);

    const spoofedApproved = {
      ...unsigned,
      approvedPlugins: [
        {
          ...VALID_META,
          id: 'booster-spoof',
          url: 'https://cdn.example.test/spoof.js',
          sha256: 'd'.repeat(64),
        },
      ],
    };
    const spoofedSigned = {
      ...spoofedApproved,
      signature: sign(null, Buffer.from(JSON.stringify(spoofedApproved), 'utf8'), privateKey).toString('hex'),
    };
    expect(() => validateRemoteManifestV2(spoofedSigned, rawPub32Hex, { allowedHosts: ['cdn.example.test'] })).toThrow(/must NOT start with 'booster-'/);
  });

  test('resolveAllBundles fails closed when manifestUrl has no pubkey or devPlugins', async () => {
    const dir = makeTmpDir();
    const paths = resolveXdgPaths({ SB_DATA_DIR: join(dir, 'data'), SB_CONFIG_DIR: join(dir, 'cfg') });
    await expect(
      resolveAllBundles(
        {
          launch: false,
          restartSteam: false,
          noRestartSteam: false,
          devPlugins: [],
          frontOrigin: 'https://steambalance.cc',
          manifestUrl: 'https://cdn.steambalance.cc/manifest.json',
          manifestPollIntervalSec: 3600,
          watch: false,
          enableCefFile: false,
          disableCefFile: false,
          doctor: false,
          once: false,
          verbose: false,
          help: false,
        },
        paths,
        dir,
        new Logger({ stdout: false }),
      ),
    ).rejects.toThrow(/--manifest-pubkey/);
  });

  test('resolveAllBundles discovers framework, monorepo plugins dir, devPlugins, and userDisabledPlugins', async () => {
    const dir = makeTmpDir();
    const fwFile = join(dir, 'booster-framework.js');
    writeFileSync(fwFile, 'var meta = { version: "1.0.4" };');

    const pkgOut = join(dir, 'packages', 'booster-checkout', 'out');
    mkdirSync(pkgOut, { recursive: true });
    writeFileSync(join(pkgOut, 'booster-checkout-1.2.3.js'), '// default');
    writeFileSync(join(pkgOut, 'booster-checkout-1.2.3.meta.json'), JSON.stringify(VALID_META));

    const devJs = join(dir, 'dev-override.js');
    writeFileSync(devJs, '// dev override');
    writeFileSync(join(dir, 'dev-override.meta.json'), JSON.stringify({ ...VALID_META, version: '1.9.0' }));

    const paths = resolveXdgPaths({ SB_DATA_DIR: join(dir, 'data'), SB_CONFIG_DIR: join(dir, 'cfg') });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(paths.configFile, JSON.stringify({ userDisabledPlugins: ['community-foo'] }));

    const resolved = await resolveAllBundles(
      {
        launch: false,
        restartSteam: false,
        noRestartSteam: false,
        devPlugins: [devJs],
        frameworkPath: fwFile,
        pluginsDir: join(dir, 'packages'),
        frontOrigin: 'https://steambalance.cc',
        manifestPollIntervalSec: 3600,
        watch: false,
        enableCefFile: false,
        disableCefFile: false,
        doctor: false,
        once: false,
        verbose: false,
        help: false,
      },
      paths,
      dir,
      new Logger({ stdout: false }),
    );

    expect(resolved.plugins).toHaveLength(1);
    expect(resolved.plugins[0]!.meta.version).toBe('1.9.0');
    expect(resolved.plugins[0]!.bundleCode).toBe('// dev override');
    expect(resolved.userDisabledPlugins).toEqual(['community-foo']);
  });
});

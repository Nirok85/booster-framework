import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigStore, MAX_CONFIG_READ_BYTES, PER_PLUGIN_QUOTA_BYTES } from '../src/crypto-store';
import { StoreCountryCache } from '../src/store-country';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sb-linux-store-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ConfigStore encrypted AES-256-GCM storage', () => {
  test('round-trips JSON values and stores ciphertext with SBL1 header', () => {
    const dir = makeTmpDir();
    const store = new ConfigStore(dir);
    store.write('booster-checkout', 'settings', { enabled: true, nested: [1, 2, 'ok'] });

    const binPath = join(dir, 'booster-checkout', 'settings.bin');
    const raw = readFileSync(binPath);
    expect(raw.subarray(0, 4).toString('ascii')).toBe('SBL1');
    expect(raw.toString('utf8')).not.toContain('enabled');

    // Reload with a fresh ConfigStore using persisted .master.key
    const store2 = new ConfigStore(dir);
    expect(store2.read('booster-checkout', 'settings')).toEqual({ enabled: true, nested: [1, 2, 'ok'] });
  });

  test('tampered ciphertext or cross-slot AAD copy returns null', () => {
    const dir = makeTmpDir();
    const store = new ConfigStore(dir);
    store.write('booster-checkout', 'slotA', { secret: 42 });

    const pathA = join(dir, 'booster-checkout', 'slotA.bin');
    const buf = readFileSync(pathA);

    // Copy slotA blob to slotB — AAD is "booster-checkout/slotB" so decrypt must fail.
    writeFileSync(join(dir, 'booster-checkout', 'slotB.bin'), buf);
    expect(store.read('booster-checkout', 'slotB')).toBeNull();

    // Flip last ciphertext bit
    buf[buf.length - 1]! ^= 0xff;
    writeFileSync(pathA, buf);
    expect(store.read('booster-checkout', 'slotA')).toBeNull();
  });

  test('validates pluginId and config name', () => {
    const dir = makeTmpDir();
    const store = new ConfigStore(dir);
    expect(() => store.write('../escape', 'ok', 1)).toThrow();
    expect(() => store.write('booster-checkout', 'bad/name', 1)).toThrow();
    expect(() => store.write('booster-checkout', 'a'.repeat(33), 1)).toThrow();
    expect(store.read('../escape', 'ok')).toBeNull();
    expect(store.read('booster-checkout', 'missing')).toBeNull();
  });

  test('enforces >256KB read cap and 4MB per-plugin quota', () => {
    const dir = makeTmpDir();
    const store = new ConfigStore(dir);

    const largeStr = 'x'.repeat(MAX_CONFIG_READ_BYTES + 100);
    store.write('booster-checkout', 'huge', { data: largeStr });
    expect(store.read('booster-checkout', 'huge')).toBeNull();

    // Fill near quota (each write is ~2MB plaintext), rewriting same slot replaces rather than adds
    const twoMb = 'a'.repeat(2 * 1024 * 1024);
    store.write('booster-addfunds', 'part1', twoMb);
    store.write('booster-addfunds', 'part1', twoMb);
    const twoMbPlus = 'b'.repeat(PER_PLUGIN_QUOTA_BYTES - 2 * 1024 * 1024 + 100);
    expect(() => store.write('booster-addfunds', 'part2', twoMbPlus)).toThrow(/quota/);

    store.deletePluginConfigs('booster-addfunds');
    expect(existsSync(join(dir, 'booster-addfunds'))).toBe(false);
  });

  test('refuses symlinked or world/group-readable master key (L-4)', () => {
    const dir1 = makeTmpDir();
    const target = join(dir1, 'decoy');
    writeFileSync(target, 'a'.repeat(32));
    symlinkSync(target, join(dir1, '.master.key'));
    expect(() => new ConfigStore(dir1)).toThrow(/symlink/);

    const dir2 = makeTmpDir();
    new ConfigStore(dir2);
    chmodSync(join(dir2, '.master.key'), 0o644);
    expect(() => new ConfigStore(dir2)).toThrow(/permissive/);
  });
});

describe('StoreCountryCache', () => {
  test('validates steamId/ISO2 and persists across instances', () => {
    const dir = makeTmpDir();
    const file = join(dir, 'store_countries.json');
    const c1 = new StoreCountryCache(file);

    expect(c1.set('bad', 'RU')).toBe(false);
    expect(c1.set('76561198000000000', 'USA')).toBe(false);
    expect(c1.set('76561198000000000', ' kz ')).toBe(true);
    expect(c1.get('76561198000000000')).toBe('KZ');

    const c2 = new StoreCountryCache(file);
    expect(c2.get('76561198000000000')).toBe('KZ');
    expect(c2.get('not-a-steamid')).toBeNull();
  });
});

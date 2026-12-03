import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_FRONT_ORIGIN,
  ensureDirectories,
  formatHelp,
  getOrCreateSetupId,
  parseCliArgs,
  resolveXdgPaths,
} from '../src/config';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sb-linux-cfg-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('linux config & XDG paths', () => {
  test('resolveXdgPaths defaults under home when XDG/SB env unset', () => {
    const paths = resolveXdgPaths({}, '/home/tester');
    expect(paths.dataDir).toBe('/home/tester/.local/share/steambooster-linux');
    expect(paths.configDir).toBe('/home/tester/.config/steambooster-linux');
    expect(paths.configsDir).toBe('/home/nirok/.local/share'.replace('/home/nirok', '/home/tester') + '/steambooster-linux/configs');
    expect(paths.setupIdFile).toBe('/home/tester/.local/share/steambooster-linux/setup_id');
  });

  test('resolveXdgPaths respects XDG_* and SB_* overrides', () => {
    const xdgPaths = resolveXdgPaths({ XDG_DATA_HOME: '/data', XDG_CONFIG_HOME: '/cfg' }, '/home/tester');
    expect(xdgPaths.dataDir).toBe('/data/steambooster-linux');
    expect(xdgPaths.configDir).toBe('/cfg/steambooster-linux');

    const sbPaths = resolveXdgPaths(
      { XDG_DATA_HOME: '/data', SB_DATA_DIR: '/override/data', SB_CONFIG_DIR: '/override/cfg' },
      '/home/tester',
    );
    expect(sbPaths.dataDir).toBe('/override/data');
    expect(sbPaths.configDir).toBe('/override/cfg');
  });

  test('ensureDirectories creates private 0700 folders', () => {
    const base = makeTmpDir();
    const paths = resolveXdgPaths({ SB_DATA_DIR: join(base, 'data'), SB_CONFIG_DIR: join(base, 'cfg') });
    ensureDirectories(paths);
    for (const dir of [paths.dataDir, paths.configDir, paths.logsDir, paths.configsDir, paths.cacheDir, paths.bundlesDir]) {
      const mode = statSync(dir).mode & 0o777;
      expect(mode).toBe(0o700);
    }
  });

  test('getOrCreateSetupId creates UUIDv4 once and persists, regenerates on corruption', () => {
    const base = makeTmpDir();
    const idFile = join(base, 'setup_id');
    const first = getOrCreateSetupId(idFile);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(getOrCreateSetupId(idFile)).toBe(first);
    expect(readFileSync(idFile, 'utf8').trim()).toBe(first);

    writeFileSync(idFile, 'not-a-uuid');
    const regenerated = getOrCreateSetupId(idFile);
    expect(regenerated).not.toBe(first);
    expect(regenerated).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  test('parseCliArgs parses flags, env defaults, and validates front URL & ports', () => {
    const cfg = parseCliArgs(
      [
        '--launch',
        '--watch',
        '--devtools-port', '9222',
        '--dev-plugin=./foo.js',
        '--framework-path', './fw.js',
        '--front-url=https://example.test/app',
        '--verbose',
      ],
      {},
    );
    expect(cfg.launch).toBe(true);
    expect(cfg.watch).toBe(true);
    expect(cfg.devtoolsPort).toBe(9222);
    expect(cfg.devPlugins).toEqual([resolve('./foo.js')]);
    expect(cfg.frameworkPath).toBe(resolve('./fw.js'));
    expect(cfg.frontOrigin).toBe('https://example.test');
    expect(cfg.manifestPollIntervalSec).toBe(5);
    expect(cfg.verbose).toBe(true);

    const def = parseCliArgs([], {});
    expect(def.frontOrigin).toBe(DEFAULT_FRONT_ORIGIN);
    expect(def.manifestPollIntervalSec).toBe(3600);

    expect(() => parseCliArgs(['--front-url=http://insecure.local'], {})).toThrow();
    expect(() => parseCliArgs(['--front-url=https://user:pass@steambalance.cc'], {})).toThrow();
    expect(() => parseCliArgs(['--manifest-url=http://insecure.local/m.json'], {})).toThrow();
    expect(() => parseCliArgs(['--dev-plugin=./foo.js'], { SB_PRODUCTION: '1' })).toThrow(/SB_PRODUCTION=1/);
    expect(() => parseCliArgs(['--devtools-port=70000'], {})).toThrow();
    expect(() => parseCliArgs(['--unknown-flag'], {})).toThrow();
  });

  test('formatHelp includes key flags', () => {
    const help = formatHelp();
    expect(help).toContain('--devtools-port');
    expect(help).toContain('--launch');
    expect(help).toContain('--doctor');
  });
});

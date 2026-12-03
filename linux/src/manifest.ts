import { createHash, verify as cryptoVerify } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  SUPPORTED_API_VERSIONS,
} from '../../src/api/api-types';
import {
  PLUGIN_ID_REGEX,
  SEMVER_REGEX,
  validatePluginMeta,
  type PluginMeta,
} from '../../src/testing/plugin-meta';
import type { CliConfig, LinuxPaths } from './config';
import type { Logger } from './logger';

export interface ResolvedPlugin {
  meta: PluginMeta;
  required: boolean;
  bundlePath: string;
  bundleCode: string;
  sha256: string;
}

export interface ResolvedBundles {
  frameworkPath: string;
  frameworkCode: string;
  frameworkSha256: string;
  plugins: ResolvedPlugin[];
  tabbedShellHints: string[];
  userDisabledPlugins: string[];
  disabled: boolean;
  disabledMessage?: string;
}

export interface RemoteManifestV2 {
  schemaVersion: 2;
  disabled?: boolean;
  disabledMessage?: string;
  framework: {
    version: string;
    url: string;
    sha256: string;
  };
  requiredPlugins?: RemoteManifestPluginEntry[];
  approvedPlugins?: RemoteManifestPluginEntry[];
  tabbedShellHints?: string[];
  signature?: string;
  issuedAt?: string;
}

export interface RemoteManifestPluginEntry extends PluginMeta {
  url: string;
  sha256: string;
  required?: boolean;
}

export const DEFAULT_MANIFEST_ALLOWED_HOSTS: readonly string[] = [
  'steambalance.cc',
  'cdn.steambalance.cc',
  'releases.steambalance.cc',
];

const SHA256_RE = /^[a-f0-9]{64}$/i;
const MAX_MANIFEST_URL_LEN = 2048;
const MAX_TABBED_HINTS = 32;
const TABBED_HINT_SELECTOR_RE = /^[a-zA-Z0-9_.\-#\s>\[\]="':(),+~*-]{1,128}$/;

export function isSafeTabbedHintSelector(sel: unknown): sel is string {
  if (typeof sel !== 'string') return false;
  if (!TABBED_HINT_SELECTOR_RE.test(sel)) return false;
  if (/[{};@]|\/\*|\*\/|expression\(|url\(/i.test(sel)) return false;
  return true;
}

export function validateTabbedShellHints(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error('manifest schema: tabbedShellHints must be an array');
  }
  if (raw.length > MAX_TABBED_HINTS) {
    throw new Error(`manifest schema: tabbedShellHints exceeds limit (${MAX_TABBED_HINTS})`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (!isSafeTabbedHintSelector(item)) {
      throw new Error('manifest schema: invalid tabbedShellHints CSS selector');
    }
    out.push(item);
  }
  return out;
}

function validateManifestHttpsUrl(rawUrl: unknown, allowedHosts: ReadonlySet<string>, label: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new Error(`${label}: https url required`);
  }
  if (rawUrl.length > MAX_MANIFEST_URL_LEN) {
    throw new Error(`${label}: url exceeds ${MAX_MANIFEST_URL_LEN} chars`);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label}: invalid url`);
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${label}: https url without userinfo required`);
  }
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error(`${label}: host not in manifest allowlist (${parsed.hostname})`);
  }
  return parsed.toString();
}

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export function resolveFrameworkPath(cfg: CliConfig, paths: LinuxPaths, execBaseDir: string): string {
  const candidates = cfg.frameworkPath
    ? [cfg.frameworkPath]
    : [
        resolve(execBaseDir, '../out/booster-framework.js'),
        resolve(execBaseDir, '../../out/booster-framework.js'),
        join(paths.bundlesDir, 'booster-framework.js'),
      ];

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(
    `booster-framework.js not found. Checked: ${candidates.join(', ')}. ` +
      'Run `bun run build` in booster-framework or pass --framework-path=<path>.',
  );
}

export function discoverDefaultPluginBundles(
  cfg: CliConfig,
  paths: LinuxPaths,
  execBaseDir: string,
): string[] {
  const rawRoots = cfg.pluginsDir
    ? [cfg.pluginsDir]
    : [
        resolve(execBaseDir, '../../booster-plugins/packages'),
        resolve(execBaseDir, '../../../booster-plugins/packages'),
        join(paths.bundlesDir, 'plugins'),
      ];
  const roots = rawRoots.filter((p): p is string => typeof p === 'string' && p.length > 0 && existsSync(p));

  const found: string[] = [];
  const seenDirs = new Set<string>();

  for (const root of roots) {
    if (seenDirs.has(root)) continue;
    seenDirs.add(root);

    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.map')) {
        found.push(join(root, entry.name));
      } else if (entry.isDirectory()) {
        const outDir = join(root, entry.name, 'out');
        if (!existsSync(outDir)) continue;
        const jsFiles = readdirSync(outDir)
          .filter((f) => f.endsWith('.js') && !f.endsWith('.map'))
          .sort();
        if (jsFiles.length > 0) {
          found.push(join(outDir, jsFiles[jsFiles.length - 1]!));
        }
      }
    }
    if (found.length > 0) break;
  }
  return found;
}

export function loadLocalPluginBundle(bundlePath: string): ResolvedPlugin {
  const abs = resolve(bundlePath);
  if (!existsSync(abs)) {
    throw new Error(`Plugin bundle not found: ${abs}`);
  }
  const metaPath = abs.replace(/\.js$/, '.meta.json');
  if (!existsSync(metaPath)) {
    throw new Error(`Sidecar .meta.json not found for ${abs} (expected ${metaPath})`);
  }
  const rawMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
  const vr = validatePluginMeta(rawMeta);
  if (!vr.ok) {
    throw new Error(`${metaPath}: ${vr.error}`);
  }
  const meta = vr.meta;
  if (!SUPPORTED_API_VERSIONS.has(meta.apiVersion)) {
    throw new Error(`${metaPath}: unsupported apiVersion ${meta.apiVersion}`);
  }
  for (const pat of meta.urlPatterns) {
    try {
      new RegExp(pat);
    } catch {
      throw new Error(`${metaPath}: invalid urlPattern regex '${pat}'`);
    }
  }
  const bundleCode = readFileSync(abs, 'utf8');
  return {
    meta,
    required: meta.id.startsWith('booster-'),
    bundlePath: abs,
    bundleCode,
    sha256: sha256Hex(bundleCode),
  };
}

export function loadUserDisabledPlugins(paths: LinuxPaths): string[] {
  if (!existsSync(paths.configFile)) return [];
  try {
    const parsed = JSON.parse(readFileSync(paths.configFile, 'utf8')) as { userDisabledPlugins?: unknown };
    if (!Array.isArray(parsed?.userDisabledPlugins)) return [];
    return parsed.userDisabledPlugins.filter((id): id is string => typeof id === 'string');
  } catch {
    return [];
  }
}

export function validateRemoteManifestV2(
  raw: unknown,
  pubkeyHexOrB64: string,
  opts?: { allowedHosts?: readonly string[] },
): RemoteManifestV2 {
  if (typeof pubkeyHexOrB64 !== 'string' || !pubkeyHexOrB64.trim()) {
    throw new Error('manifest verification failed: Ed25519 --manifest-pubkey is required (fail-closed)');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest schema: expected object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 2) {
    throw new Error('manifest schema: schemaVersion must be 2');
  }

  if (typeof obj.signature !== 'string' || !obj.signature) {
    throw new Error('manifest signature missing');
  }
  const { signature: sigStr, ...unsigned } = obj;
  const payload = Buffer.from(JSON.stringify(unsigned), 'utf8');
  const sigBuf = /^[a-f0-9]+$/i.test(sigStr)
    ? Buffer.from(sigStr, 'hex')
    : Buffer.from(sigStr, 'base64');
  if (sigBuf.length !== 64) {
    throw new Error('manifest signature length != 64');
  }
  const pubRaw = /^[a-f0-9]+$/i.test(pubkeyHexOrB64.trim())
    ? Buffer.from(pubkeyHexOrB64.trim(), 'hex')
    : Buffer.from(pubkeyHexOrB64.trim(), 'base64');
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const keyDer = pubRaw.length === 32 ? Buffer.concat([spkiPrefix, pubRaw]) : pubRaw;
  let sigOk = false;
  try {
    sigOk = cryptoVerify(null, payload, { key: keyDer, format: 'der', type: 'spki' }, sigBuf);
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    throw new Error('manifest signature verify failed');
  }

  if (!obj.framework || typeof obj.framework !== 'object') {
    throw new Error('manifest schema: framework block missing');
  }
  const fw = obj.framework as Record<string, unknown>;
  if (typeof fw.version !== 'string' || !SEMVER_REGEX.test(fw.version)) {
    throw new Error('manifest framework: valid semver version required');
  }
  const allowedHosts = new Set(
    (opts?.allowedHosts ?? DEFAULT_MANIFEST_ALLOWED_HOSTS).map((h) => h.toLowerCase()),
  );
  validateManifestHttpsUrl(fw.url, allowedHosts, 'manifest framework');
  if (typeof fw.sha256 !== 'string' || !SHA256_RE.test(fw.sha256)) {
    throw new Error('manifest framework: invalid sha256 hex');
  }

  validateTabbedShellHints(obj.tabbedShellHints);

  const validateEntries = (arr: unknown, requiredList: boolean): RemoteManifestPluginEntry[] => {
    if (arr === undefined) return [];
    if (!Array.isArray(arr)) throw new Error('manifest plugins must be array');
    const out: RemoteManifestPluginEntry[] = [];
    for (const item of arr) {
      const vr = validatePluginMeta(item);
      if (!vr.ok) throw new Error(vr.error);
      const entry = item as Record<string, unknown>;
      const id = vr.meta.id;
      if (!PLUGIN_ID_REGEX.test(id)) throw new Error(`plugin entry: invalid id '${id}'`);
      if (!SEMVER_REGEX.test(vr.meta.version)) throw new Error(`plugin entry: invalid version '${vr.meta.version}'`);
      if (requiredList && !id.startsWith('booster-')) {
        throw new Error(`requiredPlugins[].id must start with 'booster-': ${id}`);
      }
      if (!requiredList && id.startsWith('booster-')) {
        throw new Error(`approvedPlugins[].id must NOT start with 'booster-': ${id}`);
      }
      validateManifestHttpsUrl(entry.url, allowedHosts, `plugin entry '${id}'`);
      if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
        throw new Error(`plugin entry: invalid sha256 hex (${id})`);
      }
      out.push({ ...vr.meta, url: String(entry.url), sha256: entry.sha256.toLowerCase(), required: requiredList });
    }
    return out;
  };

  validateEntries(obj.requiredPlugins, true);
  validateEntries(obj.approvedPlugins, false);
  return raw as RemoteManifestV2;
}

async function fetchVerifiedBundle(url: string, expectedSha256: string, cacheFile: string): Promise<string> {
  if (existsSync(cacheFile)) {
    const cached = readFileSync(cacheFile, 'utf8');
    if (sha256Hex(cached) === expectedSha256.toLowerCase()) {
      return cached;
    }
  }
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const text = await res.text();
  const actual = sha256Hex(text);
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(`sha256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
  }
  const dir = dirname(cacheFile);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(cacheFile, text, { mode: 0o600 });
  return text;
}

export async function resolveAllBundles(
  cfg: CliConfig,
  paths: LinuxPaths,
  execBaseDir: string,
  logger: Logger,
): Promise<ResolvedBundles> {
  const userDisabledPlugins = loadUserDisabledPlugins(paths);

  if (cfg.manifestUrl) {
    if (!cfg.manifestPubkey) {
      throw new Error('--manifest-url requires --manifest-pubkey (refusing unverified unsigned manifest)');
    }
    if (cfg.devPlugins.length > 0) {
      throw new Error('--dev-plugin cannot be combined with remote signed --manifest-url');
    }
    const frontHost = new URL(cfg.frontOrigin).hostname;
    const allowedHosts = Array.from(new Set([...DEFAULT_MANIFEST_ALLOWED_HOSTS, frontHost]));
    const res = await fetch(cfg.manifestUrl, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`manifest fetch failed: HTTP ${res.status}`);
    const manifest = validateRemoteManifestV2(await res.json(), cfg.manifestPubkey, { allowedHosts });
    if (manifest.disabled) {
      logger.warn('manifest', 'manifest disabled — skipping injection', {
        message: manifest.disabledMessage?.slice(0, 512),
      });
      return {
        frameworkPath: '',
        frameworkCode: '',
        frameworkSha256: '',
        plugins: [],
        tabbedShellHints: [],
        userDisabledPlugins,
        disabled: true,
        disabledMessage: manifest.disabledMessage,
      };
    }
    const fwCode = await fetchVerifiedBundle(
      manifest.framework.url,
      manifest.framework.sha256,
      join(paths.cacheDir, `framework-${manifest.framework.sha256}.js`),
    );
    const pluginsById = new Map<string, ResolvedPlugin>();
    for (const entry of [...(manifest.requiredPlugins ?? []), ...(manifest.approvedPlugins ?? [])]) {
      const code = await fetchVerifiedBundle(
        entry.url,
        entry.sha256,
        join(paths.cacheDir, `${entry.id}-${entry.sha256}.js`),
      );
      pluginsById.set(entry.id, {
        meta: entry,
        required: Boolean(entry.required),
        bundlePath: join(paths.cacheDir, `${entry.id}-${entry.sha256}.js`),
        bundleCode: code,
        sha256: entry.sha256,
      });
    }
    const validatedHints = validateTabbedShellHints(manifest.tabbedShellHints);
    return {
      frameworkPath: join(paths.cacheDir, `framework-${manifest.framework.sha256}.js`),
      frameworkCode: fwCode,
      frameworkSha256: manifest.framework.sha256,
      plugins: Array.from(pluginsById.values()),
      tabbedShellHints: validatedHints,
      userDisabledPlugins,
      disabled: false,
    };
  }

  if (process.env['SB_PRODUCTION'] === '1' && cfg.devPlugins.length > 0) {
    throw new Error('--dev-plugin is disabled when SB_PRODUCTION=1');
  }

  const frameworkPath = resolveFrameworkPath(cfg, paths, execBaseDir);
  const frameworkCode = readFileSync(frameworkPath, 'utf8');
  const pluginsById = new Map<string, ResolvedPlugin>();

  for (const path of discoverDefaultPluginBundles(cfg, paths, execBaseDir)) {
    try {
      const p = loadLocalPluginBundle(path);
      pluginsById.set(p.meta.id, p);
    } catch (err) {
      logger.warn('manifest', `skipping plugin bundle ${path}: ${String(err)}`);
    }
  }
  for (const devPath of cfg.devPlugins) {
    const p = loadLocalPluginBundle(devPath);
    pluginsById.set(p.meta.id, p);
  }

  return {
    frameworkPath,
    frameworkCode,
    frameworkSha256: sha256Hex(frameworkCode),
    plugins: Array.from(pluginsById.values()),
    tabbedShellHints: [],
    userDisabledPlugins,
    disabled: false,
  };
}

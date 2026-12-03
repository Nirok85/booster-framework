import { createHash, randomBytes, verify as cryptoVerify } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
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
export const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
export const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;
export const MAX_MANIFEST_PLUGINS = 32;
export const MAX_TOTAL_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const MAX_URL_PATTERNS_PER_PLUGIN = 32;
const MAX_URL_PATTERN_LEN = 256;
const MAX_TOPICS_PER_PLUGIN = 32;
const MAX_HOSTS_PER_PLUGIN = 16;
const MAX_DISABLED_MSG_LEN = 512;

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.split('-', 2);
    const nums = (core ?? '').split('.').map((n) => Number.parseInt(n, 10) || 0);
    return {
      major: nums[0] ?? 0,
      minor: nums[1] ?? 0,
      patch: nums[2] ?? 0,
      pre: pre ? pre.split('.') : [],
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

function extractVersionFromFilename(filePath: string): string | null {
  const base = basename(filePath, '.js');
  const m = /-(\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)$/i.exec(base);
  return m?.[1] ?? null;
}

function writeFileAtomicSync(filePath: string, content: string, mode: number = 0o600): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink cache file: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, filePath);
}

interface DownloadBudget {
  used: number;
  limit: number;
}

async function readResponseTextWithLimit(
  res: Response,
  maxBytes: number,
  timeoutMs: number,
  label: string,
  budget?: DownloadBudget,
): Promise<string> {
  const cl = res.headers.get('content-length');
  if (cl !== null) {
    const n = Number(cl);
    if (Number.isFinite(n)) {
      if (n > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`${label}: response Content-Length exceeds cap (${n} > ${maxBytes})`);
      }
      if (budget && budget.used + n > budget.limit) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`${label}: exceeds total download budget (${budget.limit})`);
      }
    }
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`${label}: response exceeds cap (${buf.byteLength} > ${maxBytes})`);
    }
    if (budget) {
      if (budget.used + buf.byteLength > budget.limit) {
        throw new Error(`${label}: exceeds total download budget (${budget.limit})`);
      }
      budget.used += buf.byteLength;
    }
    return buf.toString('utf8');
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`${label}: response read timeout after ${timeoutMs}ms`);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const step = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label}: response read timeout after ${timeoutMs}ms`)), remaining);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
      if (step.done) break;
      const chunk = step.value;
      total += chunk.byteLength;
      if (total > maxBytes) {
        throw new Error(`${label}: response exceeds cap (> ${maxBytes} bytes)`);
      }
      if (budget && budget.used + total > budget.limit) {
        throw new Error(`${label}: exceeds total download budget (${budget.limit} bytes)`);
      }
      chunks.push(chunk);
    }
    if (budget) budget.used += total;
    return Buffer.concat(chunks, total).toString('utf8');
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
}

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

    const dirEntries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const flatFiles: string[] = [];
    for (const entry of dirEntries) {
      if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.map')) {
        flatFiles.push(join(root, entry.name));
      } else if (entry.isDirectory()) {
        const outDir = join(root, entry.name, 'out');
        if (!existsSync(outDir)) continue;
        const jsFiles = readdirSync(outDir)
          .filter((f) => f.endsWith('.js') && !f.endsWith('.map'))
          .sort((a, b) => {
            const va = extractVersionFromFilename(a);
            const vb = extractVersionFromFilename(b);
            if (va && vb) {
              const cmp = compareSemver(va, vb);
              if (cmp !== 0) return cmp;
            }
            return a.localeCompare(b);
          });
        if (jsFiles.length > 0) {
          found.push(join(outDir, jsFiles[jsFiles.length - 1]!));
        }
      }
    }
    flatFiles.sort((a, b) => {
      const va = extractVersionFromFilename(a);
      const vb = extractVersionFromFilename(b);
      if (va && vb) {
        const cmp = compareSemver(va, vb);
        if (cmp !== 0) return cmp;
      }
      return a.localeCompare(b);
    });
    found.push(...flatFiles);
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
  if (obj.disabledMessage !== undefined) {
    if (typeof obj.disabledMessage !== 'string' || obj.disabledMessage.length > MAX_DISABLED_MSG_LEN) {
      throw new Error(`manifest schema: disabledMessage exceeds ${MAX_DISABLED_MSG_LEN} chars`);
    }
  }

  const seenIds = new Set<string>();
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
      if (seenIds.has(id)) {
        throw new Error(`manifest schema: duplicate plugin id '${id}'`);
      }
      seenIds.add(id);
      if (seenIds.size > MAX_MANIFEST_PLUGINS) {
        throw new Error(`manifest schema: plugin count exceeds limit (${MAX_MANIFEST_PLUGINS})`);
      }
      if (vr.meta.urlPatterns.length > MAX_URL_PATTERNS_PER_PLUGIN) {
        throw new Error(`plugin '${id}': urlPatterns exceeds limit (${MAX_URL_PATTERNS_PER_PLUGIN})`);
      }
      for (const pat of vr.meta.urlPatterns) {
        if (pat.length > MAX_URL_PATTERN_LEN) {
          throw new Error(`plugin '${id}': urlPattern exceeds ${MAX_URL_PATTERN_LEN} chars`);
        }
        try {
          new RegExp(pat);
        } catch {
          throw new Error(`plugin '${id}': invalid urlPattern regex`);
        }
      }
      if ((vr.meta.subscribeTopics?.length ?? 0) > MAX_TOPICS_PER_PLUGIN) {
        throw new Error(`plugin '${id}': subscribeTopics exceeds limit (${MAX_TOPICS_PER_PLUGIN})`);
      }
      if ((vr.meta.allowedHosts?.length ?? 0) > MAX_HOSTS_PER_PLUGIN) {
        throw new Error(`plugin '${id}': allowedHosts exceeds limit (${MAX_HOSTS_PER_PLUGIN})`);
      }
      if (requiredList && !id.startsWith('booster-')) {
        throw new Error(`requiredPlugins[].id must start with 'booster-': ${id}`);
      }
      if (!requiredList && id.startsWith('booster-')) {
        throw new Error(`approvedPlugins[].id must NOT start with 'booster-': ${id}`);
      }
      if (entry.required !== undefined) {
        if (typeof entry.required !== 'boolean' || entry.required !== requiredList) {
          throw new Error(`plugin '${id}': 'required' mismatches list (${requiredList})`);
        }
      }
      validateManifestHttpsUrl(entry.url, allowedHosts, `plugin entry '${id}'`);
      if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
        throw new Error(`plugin entry: invalid sha256 hex (${id})`);
      }
      out.push({ ...vr.meta, url: String(entry.url), sha256: entry.sha256.toLowerCase(), required: requiredList });
    }
    return out;
  };

  const requiredPlugins = validateEntries(obj.requiredPlugins, true);
  const approvedPlugins = validateEntries(obj.approvedPlugins, false);
  return {
    ...(unsigned as Omit<RemoteManifestV2, 'requiredPlugins' | 'approvedPlugins'>),
    signature: sigStr,
    requiredPlugins,
    approvedPlugins,
  } as RemoteManifestV2;
}

async function fetchVerifiedBundle(
  url: string,
  expectedSha256: string,
  cacheFile: string,
  budget?: DownloadBudget,
): Promise<string> {
  try {
    if (existsSync(cacheFile) && !lstatSync(cacheFile).isSymbolicLink()) {
      const cached = readFileSync(cacheFile, 'utf8');
      if (Buffer.byteLength(cached, 'utf8') <= MAX_BUNDLE_BYTES && sha256Hex(cached) === expectedSha256.toLowerCase()) {
        return cached;
      }
    }
  } catch { /* re-fetch */ }

  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const text = await readResponseTextWithLimit(res, MAX_BUNDLE_BYTES, 15000, url, budget);
  const actual = sha256Hex(text);
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(`sha256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
  }
  writeFileAtomicSync(cacheFile, text, 0o600);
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
    const budget: DownloadBudget = { used: 0, limit: MAX_TOTAL_DOWNLOAD_BYTES };
    const res = await fetch(cfg.manifestUrl, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`manifest fetch failed: HTTP ${res.status}`);
    const manifestText = await readResponseTextWithLimit(
      res,
      MAX_MANIFEST_BYTES,
      15000,
      cfg.manifestUrl,
      budget,
    );
    const parsedManifest = JSON.parse(manifestText) as unknown;
    const manifest = validateRemoteManifestV2(parsedManifest, cfg.manifestPubkey, { allowedHosts });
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
      budget,
    );
    const pluginsById = new Map<string, ResolvedPlugin>();
    for (const entry of [...(manifest.requiredPlugins ?? []), ...(manifest.approvedPlugins ?? [])]) {
      const code = await fetchVerifiedBundle(
        entry.url,
        entry.sha256,
        join(paths.cacheDir, `${entry.id}-${entry.sha256}.js`),
        budget,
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
      const prev = pluginsById.get(p.meta.id);
      if (prev) {
        const cmp = compareSemver(p.meta.version, prev.meta.version);
        if (cmp > 0) {
          logger.warn('manifest', `replacing older local plugin ${prev.meta.id}@${prev.meta.version} with ${p.meta.version}`);
          pluginsById.set(p.meta.id, p);
        } else if (cmp === 0 && p.sha256 !== prev.sha256) {
          logger.warn('manifest', `duplicate plugin '${p.meta.id}@${p.meta.version}' with mismatched hash skipped: ${path}`);
        }
        continue;
      }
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

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

export const INJECTOR_VERSION = '1.0.4-linux';
export const DEFAULT_FRONT_ORIGIN = 'https://steambalance.cc';
export const DEFAULT_DEVTOOLS_PORT = 8080;

export interface LinuxPaths {
  dataDir: string;
  configDir: string;
  logsDir: string;
  configsDir: string;
  cacheDir: string;
  bundlesDir: string;
  setupIdFile: string;
  storeCountriesFile: string;
  configFile: string;
}

export interface CliConfig {
  launch: boolean;
  restartSteam: boolean;
  noRestartSteam: boolean;
  devtoolsPort?: number;
  devPlugins: string[];
  frameworkPath?: string;
  pluginsDir?: string;
  frontOrigin: string;
  manifestUrl?: string;
  manifestPubkey?: string;
  manifestPollIntervalSec: number;
  watch: boolean;
  steamBin?: string;
  steamDir?: string;
  enableCefFile: boolean;
  disableCefFile: boolean;
  doctor: boolean;
  once: boolean;
  verbose: boolean;
  help: boolean;
}

export function resolveXdgPaths(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): LinuxPaths {
  const xdgData = env['XDG_DATA_HOME']?.trim() || join(home, '.local', 'share');
  const xdgConfig = env['XDG_CONFIG_HOME']?.trim() || join(home, '.config');
  const dataDir = env['SB_DATA_DIR']?.trim() || join(xdgData, 'steambooster-linux');
  const configDir = env['SB_CONFIG_DIR']?.trim() || join(xdgConfig, 'steambooster-linux');
  return {
    dataDir,
    configDir,
    logsDir: join(dataDir, 'logs'),
    configsDir: join(dataDir, 'configs'),
    cacheDir: join(dataDir, 'cache'),
    bundlesDir: join(dataDir, 'bundles'),
    setupIdFile: join(dataDir, 'setup_id'),
    storeCountriesFile: join(dataDir, 'store_countries.json'),
    configFile: join(configDir, 'config.json'),
  };
}

export function ensureDirectories(paths: LinuxPaths): void {
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  for (const dir of [
    paths.dataDir,
    paths.configDir,
    paths.logsDir,
    paths.configsDir,
    paths.cacheDir,
    paths.bundlesDir,
  ]) {
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (!st) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing non-directory or symlink application path: ${dir}`);
    }
    if (currentUid !== undefined && st.uid !== currentUid) {
      throw new Error(`Directory ${dir} is not owned by current uid ${currentUid} (owner=${st.uid})`);
    }
    if ((st.mode & 0o077) !== 0) {
      chmodSync(dir, 0o700);
    }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function getOrCreateSetupId(setupIdFile: string): string {
  try {
    if (existsSync(setupIdFile)) {
      const existing = readFileSync(setupIdFile, 'utf8').trim();
      if (UUID_RE.test(existing)) return existing;
    }
  } catch { /* fall through to regenerate */ }

  const id = randomUUID();
  const dir = dirname(setupIdFile);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${setupIdFile}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, `${id}\n`, { mode: 0o600 });
  renameSync(tmp, setupIdFile);
  return id;
}

export function normalizeFrontOrigin(raw: string | undefined): string {
  const candidate = (raw ?? '').trim() || DEFAULT_FRONT_ORIGIN;
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new Error(`Invalid front origin (https without userinfo required): ${candidate}`);
  }
  return parsed.origin;
}

export function normalizeManifestUrl(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const candidate = raw.trim();
  if (candidate.length > 2048) {
    throw new Error('Invalid manifest URL: exceeds 2048 characters');
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid manifest URL: ${candidate}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new Error(`Invalid manifest URL (https without userinfo required): ${candidate}`);
  }
  return parsed.toString();
}

export function parseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): CliConfig {
  let launch = false;
  let restartSteam = false;
  let noRestartSteam = false;
  let devtoolsPort: number | undefined = env['SB_DEVTOOLS_PORT']
    ? parsePort(env['SB_DEVTOOLS_PORT'])
    : undefined;
  const devPlugins: string[] = [];
  let frameworkPath = env['SB_FRAMEWORK_PATH']?.trim() || undefined;
  let pluginsDir = env['SB_PLUGINS_PATH']?.trim() || undefined;
  let frontOriginRaw = env['SB_FRONT_URL']?.trim() || DEFAULT_FRONT_ORIGIN;
  let manifestUrl = env['SB_MANIFEST_URL']?.trim() || undefined;
  let manifestPubkey = env['SB_MANIFEST_PUBKEY']?.trim() || undefined;
  let manifestPollIntervalSec: number | undefined;
  let watch = false;
  let steamBin = env['SB_STEAM_BIN']?.trim() || undefined;
  let steamDir = env['SB_STEAM_DIR']?.trim() || undefined;
  let enableCefFile = false;
  let disableCefFile = false;
  let doctor = false;
  let once = false;
  let verbose = env['SB_VERBOSE'] === '1';
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--launch') launch = true;
    else if (arg === '--restart-steam') restartSteam = true;
    else if (arg === '--no-restart-steam') noRestartSteam = true;
    else if (arg === '--watch') watch = true;
    else if (arg === '--enable-cef-file') enableCefFile = true;
    else if (arg === '--disable-cef-file') disableCefFile = true;
    else if (arg === '--doctor') doctor = true;
    else if (arg === '--once') once = true;
    else if (arg === '--verbose' || arg === '-v') verbose = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg.startsWith('--devtools-port=')) devtoolsPort = parsePort(arg.slice('--devtools-port='.length));
    else if (arg === '--devtools-port' && argv[i + 1]) devtoolsPort = parsePort(argv[++i]!);
    else if (arg.startsWith('--port=')) devtoolsPort = parsePort(arg.slice('--port='.length));
    else if (arg === '--port' && argv[i + 1]) devtoolsPort = parsePort(argv[++i]!);
    else if (arg.startsWith('--dev-plugin=')) devPlugins.push(resolve(arg.slice('--dev-plugin='.length)));
    else if (arg === '--dev-plugin' && argv[i + 1]) devPlugins.push(resolve(argv[++i]!));
    else if (arg.startsWith('--framework-path=')) frameworkPath = resolve(arg.slice('--framework-path='.length));
    else if (arg === '--framework-path' && argv[i + 1]) frameworkPath = resolve(argv[++i]!);
    else if (arg.startsWith('--plugins-dir=')) pluginsDir = resolve(arg.slice('--plugins-dir='.length));
    else if (arg === '--plugins-dir' && argv[i + 1]) pluginsDir = resolve(argv[++i]!);
    else if (arg.startsWith('--front-url=')) frontOriginRaw = arg.slice('--front-url='.length);
    else if (arg === '--front-url' && argv[i + 1]) frontOriginRaw = argv[++i]!;
    else if (arg.startsWith('--manifest-url=')) manifestUrl = arg.slice('--manifest-url='.length);
    else if (arg === '--manifest-url' && argv[i + 1]) manifestUrl = argv[++i]!;
    else if (arg.startsWith('--manifest-pubkey=')) manifestPubkey = arg.slice('--manifest-pubkey='.length);
    else if (arg === '--manifest-pubkey' && argv[i + 1]) manifestPubkey = argv[++i]!;
    else if (arg.startsWith('--manifest-poll-interval=')) {
      manifestPollIntervalSec = parsePositiveInt(arg.slice('--manifest-poll-interval='.length), '--manifest-poll-interval');
    } else if (arg === '--manifest-poll-interval' && argv[i + 1]) {
      manifestPollIntervalSec = parsePositiveInt(argv[++i]!, '--manifest-poll-interval');
    } else if (arg.startsWith('--steam-bin=')) steamBin = arg.slice('--steam-bin='.length);
    else if (arg === '--steam-bin' && argv[i + 1]) steamBin = argv[++i]!;
    else if (arg.startsWith('--steam-dir=')) steamDir = resolve(arg.slice('--steam-dir='.length));
    else if (arg === '--steam-dir' && argv[i + 1]) steamDir = resolve(argv[++i]!);
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (devPlugins.length > 0 && env['SB_PRODUCTION'] === '1') {
    throw new Error('--dev-plugin is disabled when SB_PRODUCTION=1');
  }

  return {
    launch,
    restartSteam,
    noRestartSteam,
    devtoolsPort,
    devPlugins,
    frameworkPath,
    pluginsDir,
    frontOrigin: normalizeFrontOrigin(frontOriginRaw),
    manifestUrl: normalizeManifestUrl(manifestUrl),
    manifestPubkey,
    manifestPollIntervalSec: manifestPollIntervalSec ?? (watch ? 5 : 3600),
    watch,
    steamBin,
    steamDir,
    enableCefFile,
    disableCefFile,
    doctor,
    once,
    verbose,
    help,
  };
}

function parsePort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid port: ${raw}`);
  }
  return n;
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid ${flag}: ${raw}`);
  }
  return n;
}

export function formatHelp(): string {
  return [
    'steambooster-linux — SteamBooster native Linux CDP injector',
    '',
    'Usage:',
    '  steambooster-linux [options]',
    '',
    'Options:',
    '  --launch                       Launch Steam with CEF debugging if not running',
    '  --restart-steam                Restart Steam with CEF debugging if already running without CDP',
    '  --no-restart-steam             Do not restart a running Steam instance',
    '  --devtools-port=<port>         Explicit CDP port (default: detect active port or 8080)',
    '  --dev-plugin=<path>            Load local plugin bundle (.js + sibling .meta.json), repeatable',
    '  --framework-path=<path>        Override booster-framework.js bundle path',
    '  --plugins-dir=<path>           Override plugins directory (or booster-plugins monorepo)',
    '  --front-url=<https://...>      Override SteamBalance front origin (default: https://steambalance.cc)',
    '  --manifest-url=<url>           Optional remote signed v2 manifest URL',
    '  --manifest-pubkey=<hex|b64>    Ed25519 public key for remote manifest verification',
    '  --manifest-poll-interval=<s>   Poll interval in seconds (default: 3600, or 5 with --watch)',
    '  --watch                        Watch framework/plugin bundles and hot-reload on change',
    '  --steam-bin=<cmd>              Override Steam binary/launcher command',
    '  --steam-dir=<dir>              Override Steam root directory',
    '  --enable-cef-file              Create .cef-enable-remote-debugging in Steam dir and exit',
    '  --disable-cef-file             Remove .cef-enable-remote-debugging from Steam dir and exit',
    '  --doctor                       Check Steam, CDP, bundles, and X11 helpers and exit',
    '  --once                         Inject current targets once and exit',
    '  -v, --verbose                  Enable debug logging',
    '  -h, --help                     Show this help',
  ].join('\n');
}

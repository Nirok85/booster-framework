import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, join, posix } from 'node:path';
import { spawn } from 'node:child_process';
import { DEFAULT_DEVTOOLS_PORT } from './config';
import type { Logger } from './logger';
import { validateWebSocketDebuggerUrl } from './targets';

export interface SteamLaunchCmd {
  kind: 'native' | 'flatpak' | 'custom';
  cmd: string;
  baseArgs: string[];
  display: string;
}

export interface SteamProcessState {
  steamRunning: boolean;
  steamPids: number[];
  webhelperPids: number[];
  cdpPort: number | null;
}

const TRUSTED_STEAM_BINARIES = new Set(['steam', 'steam.sh', 'steamwebhelper']);

const TRUSTED_HOME_STEAM_RE =
  /^\/home\/[^/\0]+\/(?:\.local\/share\/(?:Steam|steam)|\.steam\/(?:debian-installation|steam|root)|\.steam|\.var\/app\/com\.valvesoftware\.Steam(?:\/(?:\.local\/share\/(?:Steam|steam)|data\/Steam))?)\/(?:(?:ubuntu12_(?:32|64)|steamrt64)\/)?(?:steam|steam\.sh|steamwebhelper)$/;

const TRUSTED_SYSTEM_STEAM_PATHS = new Set([
  '/usr/bin/steam',
  '/usr/games/steam',
]);

const TRUSTED_SYSTEM_STEAM_PREFIXES = [
  '/usr/lib/steam/',
  '/usr/lib32/steam/',
  '/usr/lib64/steam/',
  '/usr/libexec/steam/',
  '/app/bin/',
  '/app/share/steam/',
  '/opt/steam/',
];

export function splitShellCommand(raw: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let hasToken = false;

  for (const ch of raw.trim()) {
    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) {
    throw new Error('Unterminated quote in --steam-bin command');
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

export function findSteamDir(override?: string, home: string = homedir()): string | null {
  const candidates = [
    override,
    join(home, '.local', 'share', 'Steam'),
    join(home, '.steam', 'steam'),
    join(home, '.steam', 'root'),
    join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
  ].filter((p): p is string => Boolean(p));

  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return null;
}

function commandExists(name: string): boolean {
  if (name.includes('/')) return existsSync(name);
  const pathEnv = process.env['PATH'] ?? '';
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    if (existsSync(join(dir, name))) return true;
  }
  return false;
}

export function findSteamLauncher(override?: string, home: string = homedir()): SteamLaunchCmd | null {
  if (override) {
    const parts = splitShellCommand(override);
    if (parts.length === 0) return null;
    const cmd = parts[0]!;
    return { kind: 'custom', cmd, baseArgs: parts.slice(1), display: override.trim() };
  }
  if (commandExists('/usr/bin/steam')) {
    return { kind: 'native', cmd: '/usr/bin/steam', baseArgs: [], display: '/usr/bin/steam' };
  }
  if (commandExists('steam')) {
    return { kind: 'native', cmd: 'steam', baseArgs: [], display: 'steam' };
  }
  const steamSh = join(home, '.local', 'share', 'Steam', 'steam.sh');
  if (existsSync(steamSh)) {
    return { kind: 'native', cmd: steamSh, baseArgs: [], display: steamSh };
  }
  if (existsSync(join(home, '.var', 'app', 'com.valvesoftware.Steam')) && commandExists('flatpak')) {
    return {
      kind: 'flatpak',
      cmd: 'flatpak',
      baseArgs: ['run', 'com.valvesoftware.Steam'],
      display: 'flatpak run com.valvesoftware.Steam',
    };
  }
  return null;
}

export function parseProcCmdline(raw: string): string[] {
  return raw.split('\0').filter((s) => s.length > 0);
}

export function extractCdpPortFromArgs(args: readonly string[]): number | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--remote-debugging-port=')) {
      const p = Number(a.slice('--remote-debugging-port='.length));
      if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
    }
    if (a === '--remote-debugging-port' && args[i + 1]) {
      const p = Number(args[i + 1]);
      if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
    }
    if (a.startsWith('-devtools-port=')) {
      const p = Number(a.slice('-devtools-port='.length));
      if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
    }
  }
  return null;
}

function readProcRealUid(procEntryDir: string): number | null {
  const statusPath = join(procEntryDir, 'status');
  if (!existsSync(statusPath)) return null;
  try {
    const status = readFileSync(statusPath, 'utf8');
    const m = /^Uid:\s*(\d+)/m.exec(status);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function readProcExePath(procEntryDir: string): string | null {
  const exePath = join(procEntryDir, 'exe');
  try {
    return realpathSync(exePath);
  } catch {
    try {
      return readlinkSync(exePath);
    } catch {
      return null;
    }
  }
}

export function isTrustedSteamBinaryPath(
  binPath: string,
  extraSteamDir?: string,
  homeDir: string = homedir(),
): boolean {
  if (!binPath || binPath.includes('\0') || !binPath.startsWith('/')) return false;
  const normalized = posix.normalize(binPath);
  if (normalized !== binPath && normalized !== binPath.replace(/\/+$/, '')) {
    // Reject non-canonical '..' or tricky unnormalized traversal segments cleanly.
    if (binPath.includes('..')) return false;
  }
  const lower = normalized.toLowerCase();
  if (lower.startsWith('/tmp/') || lower.startsWith('/var/tmp/') || lower.startsWith('/dev/shm/')) {
    return false;
  }
  const base = basename(normalized);
  if (!TRUSTED_STEAM_BINARIES.has(base)) {
    return false;
  }

  if (extraSteamDir) {
    const normExtra = posix.normalize(extraSteamDir).replace(/\/+$/, '');
    if (normExtra.startsWith('/') && (normalized.startsWith(`${normExtra}/`) || normalized === normExtra)) {
      return true;
    }
  }

  const normHome = posix.normalize(homeDir).replace(/\/+$/, '');
  if (normHome.startsWith('/')) {
    for (const root of [
      `${normHome}/.local/share/Steam`,
      `${normHome}/.local/share/steam`,
      `${normHome}/.steam`,
      `${normHome}/.var/app/com.valvesoftware.Steam`,
    ]) {
      if (normalized.startsWith(`${root}/`)) {
        const rel = normalized.slice(root.length + 1);
        if (
          /^(?:(?:debian-installation|steam|root|\.local\/share\/(?:Steam|steam)|data\/Steam)\/)?(?:(?:ubuntu12_(?:32|64)|steamrt64)\/)?(?:steam|steam\.sh|steamwebhelper)$/.test(rel)
        ) {
          return true;
        }
      }
    }
  }

  if (TRUSTED_HOME_STEAM_RE.test(normalized)) {
    return true;
  }
  if (TRUSTED_SYSTEM_STEAM_PATHS.has(normalized)) {
    return true;
  }
  for (const prefix of TRUSTED_SYSTEM_STEAM_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      const rel = normalized.slice(prefix.length);
      if (/^(?:ubuntu12_(?:32|64)\/)?(?:steam|steam\.sh|steamwebhelper)$/.test(rel)) {
        return true;
      }
    }
  }
  return false;
}

export function inspectSteamProcesses(
  procRoot: string = '/proc',
  opts?: { expectedUid?: number; steamDir?: string },
): SteamProcessState {
  const steamPids: number[] = [];
  const webhelperPids: number[] = [];
  let cdpPort: number | null = null;
  const currentUid = opts?.expectedUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);

  if (!existsSync(procRoot)) {
    return { steamRunning: false, steamPids, webhelperPids, cdpPort };
  }

  for (const entry of readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const entryDir = join(procRoot, entry);
    try {
      // On real /proc, require UID match when readable.
      const uid = readProcRealUid(entryDir);
      if (procRoot === '/proc' && currentUid !== undefined && (uid === null || uid !== currentUid)) {
        continue;
      }
      if (opts?.expectedUid !== undefined && uid !== null && uid !== opts.expectedUid) {
        continue;
      }

      const cmdRaw = readFileSync(join(entryDir, 'cmdline'), 'utf8');
      if (!cmdRaw) continue;
      const args = parseProcCmdline(cmdRaw);
      const bin = args[0] ?? '';
      const exePath = readProcExePath(entryDir);
      if (procRoot === '/proc' && !exePath) continue;
      if (exePath && !isTrustedSteamBinaryPath(exePath, opts?.steamDir)) continue;
      const verifiedPath = exePath ?? bin;
      const base = basename(bin);
      const exeBase = exePath ? basename(exePath) : base;

      if (exeBase === 'steamwebhelper' || (exePath === null && (base === 'steamwebhelper' || bin.includes('/steamwebhelper')))) {
        if (!isTrustedSteamBinaryPath(verifiedPath, opts?.steamDir)) continue;
        webhelperPids.push(pid);
        const port = extractCdpPortFromArgs(args);
        if (port !== null) cdpPort = port;
      } else if (
        exeBase === 'steam' ||
        exeBase === 'steam.sh' ||
        (exePath === null && (base === 'steam' || base === 'steam.sh' || bin.endsWith('/ubuntu12_32/steam') || bin.endsWith('/steamrt64/steam')))
      ) {
        if (!isTrustedSteamBinaryPath(verifiedPath, opts?.steamDir)) continue;
        steamPids.push(pid);
        const port = extractCdpPortFromArgs(args);
        if (port !== null && cdpPort === null) cdpPort = port;
      }
    } catch {
      /* process vanished or unreadable */
    }
  }

  return {
    steamRunning: steamPids.length > 0 || webhelperPids.length > 0,
    steamPids,
    webhelperPids,
    cdpPort,
  };
}

export function findListeningSocketInodesOnPort(
  port: number,
  procRoot: string = '/proc',
  expectedUid?: number,
): Set<string> {
  const inodes = new Set<string>();
  const uidCheck = expectedUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);

  for (const rel of ['net/tcp', 'net/tcp6']) {
    const netFile = join(procRoot, rel);
    if (!existsSync(netFile)) continue;
    let text: string;
    try {
      text = readFileSync(netFile, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n').slice(1);
    for (const rawLine of lines) {
      const cols = rawLine.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const localAddr = cols[1]!;
      const state = cols[3]!;
      const uid = Number(cols[7]!);
      const inode = cols[9]!;
      if (state !== '0A') continue; // TCP_LISTEN
      if (uidCheck !== undefined && uid !== uidCheck) continue;
      const colonIdx = localAddr.lastIndexOf(':');
      if (colonIdx < 0) continue;
      const parsedPort = Number.parseInt(localAddr.slice(colonIdx + 1), 16);
      if (parsedPort !== port) continue;
      if (inode && inode !== '0') inodes.add(inode);
    }
  }
  return inodes;
}

export function findSteamWebhelperPidsOwningPort(
  port: number,
  opts?: { procRoot?: string; expectedUid?: number; steamDir?: string },
): number[] {
  const procRoot = opts?.procRoot ?? '/proc';
  const expectedUid = opts?.expectedUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  const inodes = findListeningSocketInodesOnPort(port, procRoot, expectedUid);
  if (inodes.size === 0) return [];

  const proc = inspectSteamProcesses(procRoot, { expectedUid, steamDir: opts?.steamDir });
  const owners: number[] = [];

  for (const pid of proc.webhelperPids) {
    const fdDir = join(procRoot, String(pid), 'fd');
    if (!existsSync(fdDir)) continue;
    try {
      for (const fd of readdirSync(fdDir)) {
        try {
          const target = readlinkSync(join(fdDir, fd));
          const m = /^socket:\[(\d+)\]$/.exec(target);
          if (m && inodes.has(m[1]!)) {
            owners.push(pid);
            break;
          }
        } catch { /* transient fd */ }
      }
    } catch { /* unreadable fd dir */ }
  }
  return owners;
}

export function setCefDebugTriggerFile(steamDir: string, enabled: boolean): string {
  const filePath = join(steamDir, '.cef-enable-remote-debugging');
  if (enabled) {
    let existingStat: ReturnType<typeof lstatSync> | null = null;
    try {
      existingStat = lstatSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
      throw new Error(`Refusing symlink trigger file: ${filePath}`);
    }
    writeFileSync(filePath, '', { mode: 0o600 });
  } else {
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || st.isFile()) rmSync(filePath, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
  return filePath;
}

export async function isCdpAlive(
  port: number,
  timeoutMs: number = 1200,
  opts?: { procRoot?: string; expectedUid?: number; steamDir?: string; skipOwnershipCheck?: boolean },
): Promise<boolean> {
  if (!opts?.skipOwnershipCheck) {
    const procRoot = opts?.procRoot ?? '/proc';
    const proc = inspectSteamProcesses(procRoot, { expectedUid: opts?.expectedUid, steamDir: opts?.steamDir });
    if (!proc.steamRunning) return false;
    const owners = findSteamWebhelperPidsOwningPort(port, opts);
    if (owners.length === 0) return false;
  }

  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const info = (await res.json()) as { Browser?: unknown; webSocketDebuggerUrl?: unknown };
    if (typeof info?.Browser !== 'string' || !/(chrome|chromium|cef|valve)/i.test(info.Browser)) {
      return false;
    }
    if (typeof info.webSocketDebuggerUrl === 'string' && info.webSocketDebuggerUrl.length > 0) {
      if (!validateWebSocketDebuggerUrl(info.webSocketDebuggerUrl, port)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function waitForCdp(
  port: number,
  timeoutMs: number = 30000,
  pollMs: number = 400,
  opts?: { procRoot?: string; expectedUid?: number; steamDir?: string; skipOwnershipCheck?: boolean },
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isCdpAlive(port, 1000, opts)) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}

export function pickFreeLocalhostPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Failed to allocate localhost ephemeral port'));
      });
    });
  });
}

export async function shutdownSteam(
  launcher: SteamLaunchCmd | null,
  logger: Logger,
  steamDir?: string,
): Promise<void> {
  if (launcher) {
    logger.info('steam', 'Requesting graceful Steam shutdown (-shutdown)...');
    const args = launcher.kind === 'flatpak'
      ? ['run', '--command=steam', 'com.valvesoftware.Steam', '-shutdown']
      : [...launcher.baseArgs, '-shutdown'];
    try {
      const child = spawn(launcher.cmd, args, { stdio: 'ignore', detached: true });
      child.unref();
    } catch (err) {
      logger.warn('steam', `Steam -shutdown failed: ${String(err)}`);
    }
  }

  const gracefulDeadline = Date.now() + 10000;
  while (Date.now() < gracefulDeadline) {
    if (!inspectSteamProcesses('/proc', { steamDir }).steamRunning) return;
    await new Promise((r) => setTimeout(r, 400));
  }

  const remaining = inspectSteamProcesses('/proc', { steamDir });
  for (const pid of [...remaining.webhelperPids, ...remaining.steamPids]) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch { /* ignore */ }
  }
  const killDeadline = Date.now() + 5000;
  while (Date.now() < killDeadline) {
    if (!inspectSteamProcesses('/proc', { steamDir }).steamRunning) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

export function spawnSteamWithCdp(launcher: SteamLaunchCmd, port: number, logger: Logger): void {
  const args = [...launcher.baseArgs, '-cef-enable-debugging', `-devtools-port=${port}`];
  logger.info('steam', `Launching Steam with CDP on port ${port}: ${launcher.cmd} ${args.join(' ')}`);
  const child = spawn(launcher.cmd, args, {
    stdio: 'ignore',
    detached: true,
    env: { ...process.env },
  });
  child.unref();
}

export async function ensureSteamCdpReady(opts: {
  explicitPort?: number;
  launch: boolean;
  restartSteam: boolean;
  noRestartSteam: boolean;
  steamBin?: string;
  steamDir?: string;
  logger: Logger;
  procRoot?: string;
  skipOwnershipCheck?: boolean;
}): Promise<number> {
  const { logger } = opts;
  const procRoot = opts.procRoot ?? '/proc';
  const steamDir = findSteamDir(opts.steamDir) ?? undefined;
  const proc = inspectSteamProcesses(procRoot, { steamDir });

  // 1. Only inspect candidate ports if Steam is running & owns the CDP socket (unless skipOwnershipCheck in tests).
  if (proc.steamRunning || opts.skipOwnershipCheck) {
    const candidatePorts = Array.from(
      new Set([opts.explicitPort, proc.cdpPort, DEFAULT_DEVTOOLS_PORT].filter((p): p is number => typeof p === 'number')),
    );
    for (const p of candidatePorts) {
      if (await isCdpAlive(p, 1200, { procRoot, steamDir, skipOwnershipCheck: opts.skipOwnershipCheck })) {
        logger.info('steam', `Attached to verified Steam CDP on 127.0.0.1:${p}`);
        return p;
      }
    }
  }

  const preferredPort = opts.explicitPort ?? (await pickFreeLocalhostPort());
  const launcher = findSteamLauncher(opts.steamBin);

  if (proc.steamRunning) {
    if (opts.noRestartSteam) {
      throw new Error(
        'Steam is already running without verified CEF remote debugging (--no-restart-steam specified). ' +
          `Restart Steam with: steam -cef-enable-debugging -devtools-port=${preferredPort}`,
      );
    }
    if (!opts.restartSteam && !opts.launch) {
      throw new Error(
        `Steam is running without verified CEF debugging on port ${opts.explicitPort ?? proc.cdpPort ?? DEFAULT_DEVTOOLS_PORT}. ` +
          'Re-run with --restart-steam (or enable .cef-enable-remote-debugging via --enable-cef-file).',
      );
    }
    await shutdownSteam(launcher, logger, steamDir);
    if (!launcher) {
      throw new Error('Could not find Steam launcher binary to restart Steam.');
    }
    spawnSteamWithCdp(launcher, preferredPort, logger);
  } else {
    if (!opts.launch && !opts.restartSteam) {
      throw new Error(
        'Steam is not running and no verified Steam CDP endpoint was found. ' +
          'Re-run with --launch to start Steam automatically.',
      );
    }
    if (!launcher) {
      throw new Error('Steam executable not found. Pass --steam-bin=<path> to specify it.');
    }
    spawnSteamWithCdp(launcher, preferredPort, logger);
  }

  logger.info('steam', `Waiting for verified Steam CDP on 127.0.0.1:${preferredPort}...`);
  const ready = await waitForCdp(preferredPort, 35000, 400, {
    procRoot,
    steamDir,
    skipOwnershipCheck: opts.skipOwnershipCheck,
  });
  if (!ready) {
    throw new Error(
      `Timed out waiting for Steam CDP on 127.0.0.1:${preferredPort}. ` +
        'Try running with --enable-cef-file and restarting Steam.',
    );
  }
  logger.info('steam', `Steam CDP ready on 127.0.0.1:${preferredPort}`);
  return preferredPort;
}

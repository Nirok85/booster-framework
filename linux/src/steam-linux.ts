import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DEFAULT_DEVTOOLS_PORT } from './config';
import type { Logger } from './logger';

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
    const parts = override.trim().split(/\s+/);
    const cmd = parts[0]!;
    return { kind: 'custom', cmd, baseArgs: parts.slice(1), display: override };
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

export function inspectSteamProcesses(procRoot: string = '/proc'): SteamProcessState {
  const steamPids: number[] = [];
  const webhelperPids: number[] = [];
  let cdpPort: number | null = null;

  if (!existsSync(procRoot)) {
    return { steamRunning: false, steamPids, webhelperPids, cdpPort };
  }

  for (const entry of readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const cmdRaw = readFileSync(join(procRoot, entry, 'cmdline'), 'utf8');
      if (!cmdRaw) continue;
      const args = parseProcCmdline(cmdRaw);
      const bin = args[0] ?? '';
      const base = bin.split('/').pop() ?? '';
      if (base === 'steamwebhelper' || bin.includes('steamwebhelper')) {
        webhelperPids.push(pid);
        const port = extractCdpPortFromArgs(args);
        if (port !== null) cdpPort = port;
      } else if (
        base === 'steam' ||
        base === 'steam.sh' ||
        bin.endsWith('/ubuntu12_32/steam') ||
        bin.endsWith('/steamrt64/steam')
      ) {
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

export function setCefDebugTriggerFile(steamDir: string, enabled: boolean): string {
  const filePath = join(steamDir, '.cef-enable-remote-debugging');
  if (enabled) {
    writeFileSync(filePath, '', { mode: 0o644 });
  } else if (existsSync(filePath)) {
    rmSync(filePath, { force: true });
  }
  return filePath;
}

export async function isCdpAlive(port: number, timeoutMs: number = 1200): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function waitForCdp(
  port: number,
  timeoutMs: number = 30000,
  pollMs: number = 400,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isCdpAlive(port, 1000)) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}

export async function shutdownSteam(launcher: SteamLaunchCmd | null, logger: Logger): Promise<void> {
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
    if (!inspectSteamProcesses().steamRunning) return;
    await new Promise((r) => setTimeout(r, 400));
  }

  const remaining = inspectSteamProcesses();
  for (const pid of [...remaining.webhelperPids, ...remaining.steamPids]) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch { /* ignore */ }
  }
  const killDeadline = Date.now() + 5000;
  while (Date.now() < killDeadline) {
    if (!inspectSteamProcesses().steamRunning) return;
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
}): Promise<number> {
  const { logger } = opts;
  const preferredPort = opts.explicitPort ?? DEFAULT_DEVTOOLS_PORT;

  // 1. Check already-live CDP on explicit port or discovered steamwebhelper port.
  const proc = inspectSteamProcesses();
  const candidatePorts = Array.from(
    new Set([opts.explicitPort, proc.cdpPort, DEFAULT_DEVTOOLS_PORT].filter((p): p is number => typeof p === 'number')),
  );
  for (const p of candidatePorts) {
    if (await isCdpAlive(p)) {
      logger.info('steam', `Attached to live Steam CDP on 127.0.0.1:${p}`);
      return p;
    }
  }

  const launcher = findSteamLauncher(opts.steamBin);
  const steamDir = findSteamDir(opts.steamDir);

  if (proc.steamRunning) {
    if (opts.noRestartSteam) {
      throw new Error(
        'Steam is already running without CEF remote debugging (--no-restart-steam specified). ' +
          `Restart Steam with: steam -cef-enable-debugging -devtools-port=${preferredPort}`,
      );
    }
    if (!opts.restartSteam && !opts.launch) {
      throw new Error(
        `Steam is running without CEF debugging on port ${preferredPort}. ` +
          `Re-run with --restart-steam (or enable ~/.local/share/Steam/.cef-enable-remote-debugging via --enable-cef-file).`,
      );
    }
    if (steamDir) {
      // Also ensure .cef-enable-remote-debugging if using default port 8080 so Steam webhelper starts debuggable.
      logger.debug('steam', `Steam root detected at ${steamDir}`);
    }
    await shutdownSteam(launcher, logger);
    if (!launcher) {
      throw new Error('Could not find Steam launcher binary to restart Steam.');
    }
    spawnSteamWithCdp(launcher, preferredPort, logger);
  } else {
    if (!opts.launch && !opts.restartSteam) {
      throw new Error(
        `Steam is not running and no CDP endpoint found on 127.0.0.1:${preferredPort}. ` +
          'Re-run with --launch to start Steam automatically.',
      );
    }
    if (!launcher) {
      throw new Error('Steam executable not found. Pass --steam-bin=<path> to specify it.');
    }
    spawnSteamWithCdp(launcher, preferredPort, logger);
  }

  logger.info('steam', `Waiting for Steam CDP on 127.0.0.1:${preferredPort}...`);
  const ready = await waitForCdp(preferredPort, 35000);
  if (!ready) {
    throw new Error(
      `Timed out waiting for Steam CDP on 127.0.0.1:${preferredPort}. ` +
        'Try running with --enable-cef-file and restarting Steam.',
    );
  }
  logger.info('steam', `Steam CDP ready on 127.0.0.1:${preferredPort}`);
  return preferredPort;
}

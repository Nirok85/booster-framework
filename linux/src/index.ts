#!/usr/bin/env bun
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_DEVTOOLS_PORT,
  ensureDirectories,
  formatHelp,
  getOrCreateSetupId,
  INJECTOR_VERSION,
  parseCliArgs,
  resolveXdgPaths,
  type CliConfig,
  type LinuxPaths,
} from './config';
import { SteamBoosterInjector } from './injector';
import { Logger } from './logger';
import { resolveAllBundles } from './manifest';
import {
  ensureSteamCdpReady,
  findSteamDir,
  findSteamLauncher,
  inspectSteamProcesses,
  isCdpAlive,
  setCefDebugTriggerFile,
} from './steam-linux';

function resolveLinuxBaseDir(): string {
  // Never trust process.cwd() — only check the injector's own directory layout and XDG dataDir.
  const candidates = [
    resolve(import.meta.dir, '..'),
    resolve(dirname(process.execPath), '..'),
    resolve(dirname(process.execPath)),
    join(resolveXdgPaths().dataDir),
  ];
  for (const c of candidates) {
    if (existsSync(join(c, 'resources', 'tabbed_shell_controller.js.in'))) {
      return c;
    }
  }
  return resolve(import.meta.dir, '..');
}

function toolPresent(name: string): boolean {
  const res = spawnSync('which', [name], { stdio: 'ignore' });
  return res.status === 0;
}

async function runDoctor(cfg: CliConfig, paths: LinuxPaths, baseDir: string, logger: Logger): Promise<number> {
  console.log('=== SteamBooster Linux Doctor ===');
  console.log(`Injector version : ${INJECTOR_VERSION}`);
  console.log(`Linux base dir   : ${baseDir}`);
  console.log(`Data dir         : ${paths.dataDir}`);
  console.log(`Front origin     : ${cfg.frontOrigin}`);

  const steamDir = findSteamDir(cfg.steamDir);
  const launcher = findSteamLauncher(cfg.steamBin);
  const proc = inspectSteamProcesses('/proc', { steamDir: steamDir ?? undefined });
  const cefFile = steamDir ? join(steamDir, '.cef-enable-remote-debugging') : null;
  const cefPresent = Boolean(cefFile && existsSync(cefFile));
  console.log(`Steam dir        : ${steamDir ?? 'NOT FOUND'}`);
  console.log(`Steam launcher   : ${launcher?.display ?? 'NOT FOUND'}`);
  console.log(`CEF trigger file : ${cefPresent ? `present (${cefFile}) [WARNING: persistent CDP open on every Steam launch]` : 'absent'}`);
  console.log(`Steam running    : ${proc.steamRunning ? `yes (steam=${proc.steamPids.join(',')}, webhelper=${proc.webhelperPids.join(',')})` : 'no'}`);
  console.log(`Active CDP port  : ${proc.cdpPort ?? 'none detected'}`);

  const port = cfg.devtoolsPort ?? proc.cdpPort ?? DEFAULT_DEVTOOLS_PORT;
  const cdpUp = await isCdpAlive(port, 1200, { steamDir: steamDir ?? undefined });
  console.log(`CDP 127.0.0.1:${port}: ${cdpUp ? 'REACHABLE (verified Steam owner)' : 'unreachable / unverified'}`);
  console.log(`X11 tools        : xdotool=${toolPresent('xdotool')}, xprop=${toolPresent('xprop')}, DISPLAY=${process.env['DISPLAY'] ?? '(unset)'}, WAYLAND=${process.env['WAYLAND_DISPLAY'] ?? '(unset)'}`);

  if (cfg.manifestUrl && !cfg.manifestPubkey) {
    console.error('Manifest check FAIL: --manifest-url requires --manifest-pubkey (fail-closed verification)');
    return 1;
  }

  try {
    const bundles = await resolveAllBundles(cfg, paths, baseDir, logger);
    console.log(`Framework bundle : ${bundles.frameworkPath} (${bundles.frameworkSha256.slice(0, 12)})`);
    console.log(`Plugins (${bundles.plugins.length})      : ${bundles.plugins.map((p) => `${p.meta.id}@${p.meta.version}`).join(', ') || 'none'}`);
  } catch (err) {
    console.error(`Bundle check FAIL: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  return 0;
}

async function main(): Promise<void> {
  const cfg = parseCliArgs(process.argv.slice(2));
  if (cfg.help) {
    console.log(formatHelp());
    process.exit(0);
  }

  const paths = resolveXdgPaths();
  ensureDirectories(paths);
  const baseDir = resolveLinuxBaseDir();
  const logger = new Logger({ logsDir: paths.logsDir, verbose: cfg.verbose });

  if (cfg.enableCefFile || cfg.disableCefFile) {
    const steamDir = findSteamDir(cfg.steamDir);
    if (!steamDir) {
      logger.error('steam', 'Steam directory not found; pass --steam-dir=<dir>');
      process.exit(1);
    }
    const target = setCefDebugTriggerFile(steamDir, cfg.enableCefFile);
    logger.info('steam', cfg.enableCefFile ? `Created ${target} (mode 0600)` : `Removed ${target}`);
    if (cfg.enableCefFile) {
      logger.warn(
        'steam',
        'Security notice: .cef-enable-remote-debugging opens a localhost CDP port on every Steam launch. Disable with --disable-cef-file when not needed.',
      );
    }
    process.exit(0);
  }

  if (cfg.doctor) {
    const code = await runDoctor(cfg, paths, baseDir, logger);
    process.exit(code);
  }

  const setupId = getOrCreateSetupId(paths.setupIdFile);
  const cdpPort = await ensureSteamCdpReady({
    explicitPort: cfg.devtoolsPort,
    launch: cfg.launch,
    restartSteam: cfg.restartSteam,
    noRestartSteam: cfg.noRestartSteam,
    steamBin: cfg.steamBin,
    steamDir: cfg.steamDir,
    logger,
  });

  const host = new SteamBoosterInjector({
    cfg,
    paths,
    execBaseDir: baseDir,
    cdpPort,
    setupId,
    injectorVersion: INJECTOR_VERSION,
    logger,
  });

  await host.init();
  await host.syncTargetsOnce();

  if (cfg.once) {
    process.exit(0);
  }

  host.startLoops();
  logger.info('main', 'SteamBooster Linux injector running (Ctrl+C to stop)');

  await new Promise<void>((resolveStop) => {
    const shutdown = () => {
      logger.info('main', 'Shutting down...');
      void host.stop().finally(() => resolveStop());
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[steambooster-linux] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

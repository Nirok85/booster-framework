import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractCdpPortFromArgs,
  findSteamDir,
  findSteamLauncher,
  findSteamWebhelperPidsOwningPort,
  inspectSteamProcesses,
  isCdpAlive,
  parseProcCmdline,
  setCefDebugTriggerFile,
} from '../src/steam-linux';
import {
  classifyTarget,
  needsDomProbe,
  validateWebSocketDebuggerUrl,
  type CdpTargetInfo,
} from '../src/targets';

const FRONT = 'https://steambalance.cc';
const tempDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sb-linux-steam-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function mkTarget(partial: Partial<CdpTargetInfo>): CdpTargetInfo {
  return {
    id: partial.id ?? 'T1',
    type: partial.type ?? 'page',
    title: partial.title ?? '',
    url: partial.url ?? '',
    webSocketDebuggerUrl: partial.webSocketDebuggerUrl ?? 'ws://127.0.0.1:8080/devtools/page/T1',
  };
}

describe('CDP target classification & H-1 origin defense', () => {
  test('classifies site, steam webhosts, devtools, shared, tabbedBrowser, and main', () => {
    expect(classifyTarget(mkTarget({ url: 'https://steambalance.cc/catalog' }), FRONT)).toBe('site');
    expect(classifyTarget(mkTarget({ url: 'https://store.steampowered.com/cart/' }), FRONT)).toBe('web');
    expect(classifyTarget(mkTarget({ url: 'https://steamcommunity.com/id/me' }), FRONT)).toBe('web');
    expect(classifyTarget(mkTarget({ url: 'devtools://devtools/bundled/inspector.html' }), FRONT)).toBe('ignore');
    expect(classifyTarget(mkTarget({ title: 'SharedJSContext', url: 'https://steamloopback.host/shared.html' }), FRONT)).toBe('shared');
    expect(classifyTarget(mkTarget({ title: 'TabbedPopupBrowser', url: 'https://steamloopback.host/index.html' }), FRONT)).toBe('tabbedBrowser');
    expect(classifyTarget(mkTarget({ title: 'Steam', url: 'https://steamloopback.host/index.html' }), FRONT)).toBe('main');

    const ambiguous = mkTarget({ title: '', url: 'about:blank?createflags=4538634' });
    expect(needsDomProbe(ambiguous)).toBe(true);
    expect(classifyTarget(ambiguous, FRONT, { hasAvatarHolder: true })).toBe('main');
    expect(classifyTarget(ambiguous, FRONT, { hasTabbedBrowser: true })).toBe('tabbedBrowser');
    expect(classifyTarget(ambiguous, FRONT, { hasPopupManager: true })).toBe('shared');
  });

  test('H-1A: external origins with title=Steam or SharedJSContext are ignored, never promoted to main/shared', () => {
    expect(classifyTarget(mkTarget({ title: 'Steam', url: 'https://evil.example/x' }), FRONT)).toBe('ignore');
    expect(classifyTarget(mkTarget({ title: 'SharedJSContext', url: 'https://evil.example/x' }), FRONT)).toBe('ignore');
    expect(classifyTarget(mkTarget({ title: 'TabbedPopupBrowser', url: 'https://evil.example/x' }), FRONT)).toBe('ignore');
    expect(
      classifyTarget(mkTarget({ title: 'Steam', url: 'https://evil.example/x' }), FRONT, { hasAvatarHolder: true }),
    ).toBe('ignore');
    expect(needsDomProbe(mkTarget({ url: 'https://evil.example/x' }))).toBe(false);
    expect(needsDomProbe(mkTarget({ url: 'https://store.steampowered.com/' }))).toBe(false);
    expect(needsDomProbe(mkTarget({ title: 'SharedJSContext', url: 'https://steamloopback.host/index.html' }))).toBe(false);
    expect(needsDomProbe(mkTarget({ title: 'Other', url: 'https://steamloopback.host/index.html' }))).toBe(true);
  });

  test('H-2: validateWebSocketDebuggerUrl enforces localhost, matching port, and /devtools/ path', () => {
    expect(validateWebSocketDebuggerUrl('ws://127.0.0.1:8080/devtools/page/1', 8080)).toBe(true);
    expect(validateWebSocketDebuggerUrl('ws://127.0.0.1:9222/devtools/page/1', 8080)).toBe(false);
    expect(validateWebSocketDebuggerUrl('ws://evil.example:8080/devtools/page/1', 8080)).toBe(false);
    expect(validateWebSocketDebuggerUrl('wss://127.0.0.1:8080/devtools/page/1', 8080)).toBe(false);
    expect(validateWebSocketDebuggerUrl('ws://127.0.0.1:8080/other', 8080)).toBe(false);
  });
});

describe('Linux Steam paths, /proc ownership verification, and CEF trigger file', () => {
  test('parses NUL-delimited cmdline and extracts CDP ports', () => {
    const args = parseProcCmdline('/home/u/.local/share/Steam/ubuntu12_64/steamwebhelper\0-devtools-port=9225\0--type=gpu\0');
    expect(args).toEqual(['/home/u/.local/share/Steam/ubuntu12_64/steamwebhelper', '-devtools-port=9225', '--type=gpu']);
    expect(extractCdpPortFromArgs(args)).toBe(9225);
    expect(extractCdpPortFromArgs(['steamwebhelper', '--remote-debugging-port=8088'])).toBe(8088);
    expect(extractCdpPortFromArgs(['steamwebhelper', '--remote-debugging-port', '8089'])).toBe(8089);
    expect(extractCdpPortFromArgs(['steamwebhelper', '--remote-debugging-port=99999'])).toBeNull();
  });

  test('inspectSteamProcesses validates binary path, rejects /tmp decoys, and verifies socket inode owner', () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const fakeProc = makeTmpDir();
    mkdirSync(join(fakeProc, 'net'));
    // Port 8080 (0x1F90) listening with inode 987654 owned by uid
    writeFileSync(
      join(fakeProc, 'net', 'tcp'),
      `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n` +
        `   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  ${uid}        0 987654 1 0 100 0 0 10 0\n`,
    );

    mkdirSync(join(fakeProc, '101'));
    writeFileSync(join(fakeProc, '101', 'status'), `Name:\tsteam\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    writeFileSync(join(fakeProc, '101', 'cmdline'), '/home/u/.local/share/Steam/ubuntu12_32/steam\0-cef-enable-debugging\0-devtools-port=8080\0');

    mkdirSync(join(fakeProc, '102', 'fd'), { recursive: true });
    writeFileSync(join(fakeProc, '102', 'status'), `Name:\tsteamwebhelper\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    writeFileSync(join(fakeProc, '102', 'cmdline'), '/home/u/.local/share/Steam/ubuntu12_64/steamwebhelper\0--remote-debugging-port=8080\0');
    symlinkSync('socket:[987654]', join(fakeProc, '102', 'fd', '7'));

    // Untrusted /tmp decoy binary should be ignored (L-8)
    mkdirSync(join(fakeProc, '103'));
    writeFileSync(join(fakeProc, '103', 'status'), `Name:\tsteam\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    writeFileSync(join(fakeProc, '103', 'cmdline'), '/tmp/evil/steam\0-evil\0');

    const state = inspectSteamProcesses(fakeProc, { expectedUid: uid });
    expect(state.steamRunning).toBe(true);
    expect(state.steamPids).toEqual([101]);
    expect(state.webhelperPids).toEqual([102]);
    expect(state.cdpPort).toBe(8080);

    expect(findSteamWebhelperPidsOwningPort(8080, { procRoot: fakeProc, expectedUid: uid })).toEqual([102]);
    expect(findSteamWebhelperPidsOwningPort(9999, { procRoot: fakeProc, expectedUid: uid })).toEqual([]);
  });

  test('H-2: isCdpAlive rejects localhost port squatters when Steam does not own the socket', async () => {
    const emptyProc = makeTmpDir();
    const squatter = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return Response.json({ Browser: 'Chrome/126.0.0.0' });
      },
    });
    try {
      const alive = await isCdpAlive(squatter.port!, 1000, { procRoot: emptyProc });
      expect(alive).toBe(false);
    } finally {
      squatter.stop(true);
    }
  });

  test('findSteamDir, shell-quoted custom --steam-bin, and mode-0600 CEF trigger file', () => {
    const home = makeTmpDir();
    const steamDir = join(home, '.local', 'share', 'Steam');
    mkdirSync(steamDir, { recursive: true });
    writeFileSync(join(steamDir, 'steam.sh'), '#!/bin/sh\n');

    expect(findSteamDir(undefined, home)).toBe(steamDir);
    expect(findSteamDir('/nonexistent-override', home)).toBe(steamDir);

    const custom = findSteamLauncher('"/opt/My Steam/steam" --flag');
    expect(custom).toEqual({
      kind: 'custom',
      cmd: '/opt/My Steam/steam',
      baseArgs: ['--flag'],
      display: '"/opt/My Steam/steam" --flag',
    });

    const triggerPath = setCefDebugTriggerFile(steamDir, true);
    expect(existsSync(triggerPath)).toBe(true);
    expect(statSync(triggerPath).mode & 0o777).toBe(0o600);
    setCefDebugTriggerFile(steamDir, false);
    expect(existsSync(triggerPath)).toBe(false);

    symlinkSync(join(home, 'target'), triggerPath);
    expect(() => setCefDebugTriggerFile(steamDir, true)).toThrow(/symlink/);
  });
});

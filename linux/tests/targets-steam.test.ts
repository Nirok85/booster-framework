import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractCdpPortFromArgs,
  findSteamDir,
  findSteamLauncher,
  inspectSteamProcesses,
  parseProcCmdline,
  setCefDebugTriggerFile,
} from '../src/steam-linux';
import { classifyTarget, needsDomProbe, type CdpTargetInfo } from '../src/targets';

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

describe('CDP target classification', () => {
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

  test('skips DOM probe for external steamweb and SharedJSContext', () => {
    expect(needsDomProbe(mkTarget({ url: 'https://store.steampowered.com/' }))).toBe(false);
    expect(needsDomProbe(mkTarget({ title: 'SharedJSContext', url: 'https://steamloopback.host/index.html' }))).toBe(false);
    expect(needsDomProbe(mkTarget({ title: 'Other', url: 'https://steamloopback.host/index.html' }))).toBe(true);
  });
});

describe('Linux Steam paths, /proc scanner, and CEF trigger file', () => {
  test('parses NUL-delimited cmdline and extracts CDP ports', () => {
    const args = parseProcCmdline('/home/u/.local/share/Steam/ubuntu12_64/steamwebhelper\0-devtools-port=9225\0--type=gpu\0');
    expect(args).toEqual(['/home/u/.local/share/Steam/ubuntu12_64/steamwebhelper', '-devtools-port=9225', '--type=gpu']);
    expect(extractCdpPortFromArgs(args)).toBe(9225);
    expect(extractCdpPortFromArgs(['steamwebhelper', '--remote-debugging-port=8088'])).toBe(8088);
    expect(extractCdpPortFromArgs(['steamwebhelper', '--remote-debugging-port', '8089'])).toBe(8089);
    expect(extractCdpPortFromArgs(['steamwebhelper', '--remote-debugging-port=99999'])).toBeNull();
  });

  test('inspectSteamProcesses scans mock /proc fixture', () => {
    const fakeProc = makeTmpDir();
    mkdirSync(join(fakeProc, '101'));
    writeFileSync(join(fakeProc, '101', 'cmdline'), '/home/u/.local/share/Steam/ubuntu12_32/steam\0-cef-enable-debugging\0-devtools-port=8181\0');
    mkdirSync(join(fakeProc, '102'));
    writeFileSync(join(fakeProc, '102', 'cmdline'), '/home/u/.local/share/Steam/ubuntu12_64/steamwebhelper\0--remote-debugging-port=8181\0');
    mkdirSync(join(fakeProc, 'notapid'));
    writeFileSync(join(fakeProc, 'notapid', 'cmdline'), 'ignored\0');

    const state = inspectSteamProcesses(fakeProc);
    expect(state.steamRunning).toBe(true);
    expect(state.steamPids).toEqual([101]);
    expect(state.webhelperPids).toEqual([102]);
    expect(state.cdpPort).toBe(8181);
  });

  test('findSteamDir, findSteamLauncher custom override, and CEF debug trigger file', () => {
    const home = makeTmpDir();
    const steamDir = join(home, '.local', 'share', 'Steam');
    mkdirSync(steamDir, { recursive: true });
    writeFileSync(join(steamDir, 'steam.sh'), '#!/bin/sh\n');

    expect(findSteamDir(undefined, home)).toBe(steamDir);
    expect(findSteamDir('/nonexistent-override', home)).toBe(steamDir);

    const custom = findSteamLauncher('/opt/my-steam --flag');
    expect(custom).toEqual({
      kind: 'custom',
      cmd: '/opt/my-steam',
      baseArgs: ['--flag'],
      display: '/opt/my-steam --flag',
    });

    const triggerPath = setCefDebugTriggerFile(steamDir, true);
    expect(existsSync(triggerPath)).toBe(true);
    setCefDebugTriggerFile(steamDir, false);
    expect(existsSync(triggerPath)).toBe(false);
  });
});

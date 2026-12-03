import { spawn } from 'node:child_process';

export interface WindowGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
}

const TITLE_RATE_LIMIT_MS = 120;
const X11_CMD_TIMEOUT_MS = 800;

let lastTitleDispatchAt = 0;
let lastAppliedKey = '';
let pendingPromise: Promise<boolean> | null = null;

export function _resetX11TitleRateLimitForTests(): void {
  lastTitleDispatchAt = 0;
  lastAppliedKey = '';
  pendingPromise = null;
}

function runCommandAsync(
  cmd: string,
  args: readonly string[],
  timeoutMs: number = X11_CMD_TIMEOUT_MS,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    let proc;
    try {
      proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve({ ok: false, stdout: '' });
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      resolve({ ok: false, stdout: '' });
    }, timeoutMs);

    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 32 * 1024) stdout += chunk;
    });
    proc.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout: '' });
    });
    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout });
    });
  });
}

function parseGeometryOutput(raw: string): WindowGeometry | null {
  const x = /X=(-?\d+)/.exec(raw);
  const y = /Y=(-?\d+)/.exec(raw);
  const w = /WIDTH=(\d+)/.exec(raw);
  const h = /HEIGHT=(\d+)/.exec(raw);
  if (!x || !y || !w || !h) return null;
  return { x: Number(x[1]), y: Number(y[1]), w: Number(w[1]), h: Number(h[1]) };
}

/**
 * Sets _NET_WM_NAME / WM_NAME via asynchronous xdotool/xprop with geometry matching,
 * deduplication, and rate limiting so X11 queries never block the event loop.
 */
export async function setNativeX11WindowTitle(title: string, geometry: WindowGeometry): Promise<boolean> {
  if (!process.env['DISPLAY']) return false;
  if (!title || title.length > 200 || /[\x00-\x1f\x7f]/.test(title)) return false;

  const key = `${title}|${Math.round(geometry.x)}|${Math.round(geometry.y)}|${Math.round(geometry.w)}|${Math.round(geometry.h)}`;
  const now = Date.now();
  if (key === lastAppliedKey && now - lastTitleDispatchAt < 1000) {
    return true;
  }
  if (now - lastTitleDispatchAt < TITLE_RATE_LIMIT_MS || pendingPromise) {
    return false;
  }
  lastTitleDispatchAt = now;

  const task = (async (): Promise<boolean> => {
    const search = await runCommandAsync('xdotool', ['search', '--onlyvisible', '--class', 'steamwebhelper']);
    if (!search.ok) return false;
    const wids = search.stdout
      .split(/\s+/)
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s))
      .slice(0, 16);
    if (wids.length === 0) return false;

    let bestWid: string | null = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const wid of wids) {
      const geoRes = await runCommandAsync('xdotool', ['getwindowgeometry', '--shell', wid]);
      if (!geoRes.ok) continue;
      const g = parseGeometryOutput(geoRes.stdout);
      if (!g) continue;
      const score =
        Math.abs(g.x - geometry.x) +
        Math.abs(g.y - geometry.y) +
        Math.abs(g.w - geometry.w) * 2 +
        Math.abs(g.h - geometry.h) * 2;
      if (score < bestScore) {
        bestScore = score;
        bestWid = wid;
      }
    }

    if (!bestWid || bestScore > 480) return false;
    const setRes = await runCommandAsync('xdotool', ['set_window', '--name', title, bestWid]);
    if (!setRes.ok) return false;
    await runCommandAsync('xprop', [
      '-id', bestWid,
      '-f', '_NET_WM_NAME', '8u',
      '-set', '_NET_WM_NAME', title,
    ]);
    lastAppliedKey = key;
    return true;
  })();

  pendingPromise = task;
  try {
    return await task;
  } finally {
    if (pendingPromise === task) pendingPromise = null;
  }
}

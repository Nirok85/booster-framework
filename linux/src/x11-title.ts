import { spawnSync } from 'node:child_process';

export interface WindowGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
}

function runTool(bin: string, args: string[]): { ok: boolean; stdout: string } {
  try {
    const res = spawnSync(bin, args, { encoding: 'utf8', timeout: 1500 });
    return { ok: res.status === 0, stdout: res.stdout ?? '' };
  } catch {
    return { ok: false, stdout: '' };
  }
}

export function parseGeometryOutput(raw: string): { x: number; y: number; w: number; h: number } | null {
  const x = /X=(\d+)/.exec(raw);
  const y = /Y=(\d+)/.exec(raw);
  const w = /WIDTH=(\d+)/.exec(raw);
  const h = /HEIGHT=(\d+)/.exec(raw);
  if (!x || !y || !w || !h) return null;
  return { x: Number(x[1]), y: Number(y[1]), w: Number(w[1]), h: Number(h[1]) };
}

export function findMatchingSteamWindowId(geometry: WindowGeometry): string | null {
  if (!process.env['DISPLAY']) return null;
  const search = runTool('xdotool', ['search', '--classname', 'steam']);
  if (!search.ok) return null;
  const ids = search.stdout.split(/\s+/).filter((s) => /^\d+$/.test(s));
  if (ids.length === 0) return null;

  let bestId: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const wid of ids) {
    const g = runTool('xdotool', ['getwindowgeometry', '--shell', wid]);
    if (!g.ok) continue;
    const parsed = parseGeometryOutput(g.stdout);
    if (!parsed || parsed.w <= 0 || parsed.h <= 0) continue;
    const score =
      Math.abs(parsed.w - geometry.w) +
      Math.abs(parsed.h - geometry.h) +
      Math.abs(parsed.x - geometry.x) * 0.25 +
      Math.abs(parsed.y - geometry.y) * 0.25;
    if (score < bestScore) {
      bestScore = score;
      bestId = wid;
    }
  }
  return bestScore <= 120 ? bestId : null;
}

export function setNativeX11WindowTitle(title: string, geometry: WindowGeometry): boolean {
  if (!process.env['DISPLAY']) return false;
  if (!title || title.length > 200 || /[\r\n\0]/.test(title)) return false;

  const wid = findMatchingSteamWindowId(geometry);
  if (!wid) return false;

  const r1 = runTool('xdotool', ['set_window', '--name', title, wid]);
  const r2 = runTool('xprop', ['-id', wid, '-f', '_NET_WM_NAME', '8u', '-set', '_NET_WM_NAME', title]);
  return r1.ok || r2.ok;
}

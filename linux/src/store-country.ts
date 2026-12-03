import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const STEAM_ID_RE = /^[0-9]{17}$/;
const COUNTRY_ISO2_RE = /^[A-Z]{2}$/;

export class StoreCountryCache {
  private map = new Map<string, string>();

  constructor(private readonly filePath: string) {
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (STEAM_ID_RE.test(k) && typeof v === 'string' && COUNTRY_ISO2_RE.test(v)) {
          this.map.set(k, v);
        }
      }
    } catch { /* ignore corrupt cache */ }
  }

  private save(): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const obj: Record<string, string> = {};
    for (const [k, v] of this.map) obj[k] = v;
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  get(steamId: string): string | null {
    if (!STEAM_ID_RE.test(steamId)) return null;
    return this.map.get(steamId) ?? null;
  }

  set(steamId: string, country: string): boolean {
    if (!STEAM_ID_RE.test(steamId)) return false;
    const normalized = country.trim().toUpperCase();
    if (!COUNTRY_ISO2_RE.test(normalized)) return false;
    if (this.map.get(steamId) === normalized) return true;
    this.map.set(steamId, normalized);
    this.save();
    return true;
  }
}

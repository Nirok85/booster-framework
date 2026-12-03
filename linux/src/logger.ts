import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_BACKUPS = 5;
const REDACT_KEYS = new Set([
  'token',
  'frameworkToken',
  'relaySecret',
  'email',
  'steamId',
  'accountName',
  'bb3',
  'ff2',
  'b3b',
]);

export function sanitizeMeta(meta: unknown): Record<string, unknown> | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta as Record<string, unknown>)) {
    if (REDACT_KEYS.has(k)) {
      out[k] = '<redacted>';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeMeta(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export class Logger {
  private readonly logFile: string | null;
  private readonly minLevel: LogLevel;

  constructor(opts: { logsDir?: string; verbose?: boolean; stdout?: boolean } = {}) {
    this.minLevel = opts.verbose ? 'debug' : 'info';
    this.logFile = opts.logsDir ? join(opts.logsDir, 'steambooster.log') : null;
    if (opts.logsDir && !existsSync(opts.logsDir)) {
      mkdirSync(opts.logsDir, { recursive: true, mode: 0o700 });
    }
    this.toStdout = opts.stdout ?? true;
  }

  private readonly toStdout: boolean;

  private rotateIfNeeded(): void {
    if (!this.logFile || !existsSync(this.logFile)) return;
    try {
      const size = statSync(this.logFile).size;
      if (size < MAX_LOG_BYTES) return;
      for (let i = MAX_BACKUPS; i >= 1; i--) {
        const src = i === 1 ? this.logFile : `${this.logFile}.${i - 1}`;
        const dst = `${this.logFile}.${i}`;
        if (existsSync(dst) && i === MAX_BACKUPS) unlinkSync(dst);
        if (existsSync(src)) renameSync(src, dst);
      }
    } catch { /* best-effort rotation */ }
  }

  write(level: LogLevel, scope: string, msg: string, meta?: Record<string, unknown>): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.minLevel]) return;
    const now = new Date();
    const ts = now.toISOString().replace('T', ' ').replace('Z', '');
    const safe = sanitizeMeta(meta);
    const metaStr = safe && Object.keys(safe).length > 0 ? ` ${JSON.stringify(safe)}` : '';
    const line = `[${ts}] [${level}] [${scope}] ${msg}${metaStr}`;

    if (this.toStdout) {
      if (level === 'error' || level === 'warn') console.error(line);
      else console.log(line);
    }
    if (this.logFile) {
      try {
        this.rotateIfNeeded();
        appendFileSync(this.logFile, `${line}\n`, { mode: 0o600 });
      } catch { /* ignore file write failures */ }
    }
  }

  debug(scope: string, msg: string, meta?: Record<string, unknown>): void {
    this.write('debug', scope, msg, meta);
  }
  info(scope: string, msg: string, meta?: Record<string, unknown>): void {
    this.write('info', scope, msg, meta);
  }
  warn(scope: string, msg: string, meta?: Record<string, unknown>): void {
    this.write('warn', scope, msg, meta);
  }
  error(scope: string, msg: string, meta?: Record<string, unknown>): void {
    this.write('error', scope, msg, meta);
  }
}

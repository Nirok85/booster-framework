import { appendFileSync, existsSync, lstatSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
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
const MAX_MSG_CHARS = 4096;
const MAX_META_JSON_CHARS = 2048;
const MAX_META_DEPTH = 4;

const SENSITIVE_KEY_RE = /^(?:token|frameworkToken|relaySecret|email|steamId|accountName|bb3|ff2|b3b)$|token|secret|password|passwd|auth|cookie|session|jwt|steamid|email/i;

export function redactInlineSecrets(raw: string): string {
  return raw
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, '<jwt-redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer <redacted>')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email-redacted>')
    .replace(/\b[a-f0-9]{32,}\b/gi, '<hex-redacted>');
}

export function sanitizeLogText(raw: unknown, maxLen: number = MAX_MSG_CHARS, redact: boolean = true): string {
  const str = typeof raw === 'string' ? raw : String(raw ?? '');
  // Strip CR, LF, Unicode line/paragraph separators, and C0/DEL control chars to prevent log forging.
  let clean = str.replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, ' ');
  if (clean.length > maxLen) {
    clean = `${clean.slice(0, maxLen)}…`;
  }
  return redact ? redactInlineSecrets(clean) : clean;
}

function sanitizeMetaValue(val: unknown, depth: number): unknown {
  if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'number') {
    return val;
  }
  if (typeof val === 'string') {
    return sanitizeLogText(val, 1024);
  }
  if (depth >= MAX_META_DEPTH) {
    return '[depth-limit]';
  }
  if (Array.isArray(val)) {
    return val.slice(0, 32).map((item) => sanitizeMetaValue(item, depth + 1));
  }
  if (typeof val === 'object') {
    const out = Object.create(null) as Record<string, unknown>;
    let count = 0;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (count >= 32) break;
      count += 1;
      const cleanKey = sanitizeLogText(k, 64, false);
      if (cleanKey === '__proto__' || cleanKey === 'constructor' || cleanKey === 'prototype') continue;
      if (SENSITIVE_KEY_RE.test(cleanKey)) {
        Object.defineProperty(out, cleanKey, {
          value: '<redacted>',
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        Object.defineProperty(out, cleanKey, {
          value: sanitizeMetaValue(v, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }
  return sanitizeLogText(val, 256);
}

export function sanitizeMeta(meta: unknown): Record<string, unknown> | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  return sanitizeMetaValue(meta, 0) as Record<string, unknown>;
}

export class Logger {
  private readonly logFile: string | null;
  private readonly minLevel: LogLevel;
  private readonly toStdout: boolean;

  constructor(opts: { logsDir?: string; verbose?: boolean; stdout?: boolean } = {}) {
    this.minLevel = opts.verbose ? 'debug' : 'info';
    this.logFile = opts.logsDir ? join(opts.logsDir, 'steambooster.log') : null;
    if (opts.logsDir && !existsSync(opts.logsDir)) {
      mkdirSync(opts.logsDir, { recursive: true, mode: 0o700 });
    }
    this.toStdout = opts.stdout ?? true;
  }

  private rotateIfNeeded(): void {
    if (!this.logFile || !existsSync(this.logFile)) return;
    try {
      if (lstatSync(this.logFile).isSymbolicLink()) return;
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
    const safeLevel: LogLevel = level in LEVEL_RANK ? level : 'info';
    if (LEVEL_RANK[safeLevel] < LEVEL_RANK[this.minLevel]) return;
    const now = new Date();
    const ts = now.toISOString().replace('T', ' ').replace('Z', '');
    const safeScope = sanitizeLogText(scope, 64, false).replace(/[\[\]]/g, '_');
    const safeMsg = sanitizeLogText(msg, MAX_MSG_CHARS, true);
    const safe = sanitizeMeta(meta);
    let metaStr = '';
    if (safe && Object.keys(safe).length > 0) {
      const encoded = JSON.stringify(safe);
      metaStr = ` ${encoded.length > MAX_META_JSON_CHARS ? `${encoded.slice(0, MAX_META_JSON_CHARS)}…` : encoded}`;
    }
    const line = `[${ts}] [${safeLevel}] [${safeScope}] ${safeMsg}${metaStr}`;

    if (this.toStdout) {
      if (safeLevel === 'error' || safeLevel === 'warn') console.error(line);
      else console.log(line);
    }
    if (this.logFile) {
      try {
        try {
          if (lstatSync(this.logFile).isSymbolicLink()) return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return;
        }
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

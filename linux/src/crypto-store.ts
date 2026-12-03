import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { PLUGIN_ID_REGEX } from '../../src/testing/plugin-meta';
import type { Logger } from './logger';

export const CONFIG_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;
export const MAX_CONFIG_READ_BYTES = 256 * 1024;
export const PER_PLUGIN_QUOTA_BYTES = 4 * 1024 * 1024;

const FILE_MAGIC = Buffer.from('SBL1', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MASTER_KEY_FILENAME = '.master.key';
const APP_KEY_SALT = 'steambooster-linux-configs-v1';

export class ConfigStore {
  private readonly key: Buffer;

  constructor(
    private readonly configsDir: string,
    private readonly logger?: Logger,
  ) {
    if (!existsSync(configsDir)) {
      mkdirSync(configsDir, { recursive: true, mode: 0o700 });
    } else {
      const dirStat = lstatSync(configsDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error(`Refusing insecure configsDir: ${configsDir}`);
      }
    }
    this.key = this.loadOrCreateKey();
  }

  private loadOrCreateKey(): Buffer {
    const keyPath = join(this.configsDir, MASTER_KEY_FILENAME);
    let raw: Buffer | null = null;
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(keyPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (st) {
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refusing non-regular or symlink master key: ${keyPath}`);
      }
      if ((st.mode & 0o077) !== 0) {
        throw new Error(`Refusing overly permissive master key permissions (${(st.mode & 0o777).toString(8)}): ${keyPath}`);
      }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new Error(`Refusing master key owned by different UID (${st.uid}): ${keyPath}`);
      }
      const buf = readFileSync(keyPath);
      if (buf.length === 32) {
        raw = buf;
      } else {
        throw new Error(`Corrupt master key length (${buf.length} != 32): ${keyPath}`);
      }
    }

    if (!raw) {
      raw = randomBytes(32);
      const tmp = `${keyPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      writeFileSync(tmp, raw, { mode: 0o600 });
      renameSync(tmp, keyPath);
    }
    return createHash('sha256').update(APP_KEY_SALT).update(raw).digest();
  }

  private validateIds(pluginId: string, name: string): { ok: true } | { ok: false; reason: string } {
    if (!PLUGIN_ID_REGEX.test(pluginId)) return { ok: false, reason: 'invalid plugin_id' };
    if (!CONFIG_NAME_RE.test(name)) return { ok: false, reason: 'invalid config name' };
    return { ok: true };
  }

  private encrypt(pluginId: string, name: string, plaintext: Buffer): Buffer {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(`${pluginId}/${name}`, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([FILE_MAGIC, iv, tag, encrypted]);
  }

  private decrypt(pluginId: string, name: string, blob: Buffer): Buffer | null {
    const minLen = FILE_MAGIC.length + IV_BYTES + TAG_BYTES;
    if (blob.length < minLen) return null;
    if (!blob.subarray(0, FILE_MAGIC.length).equals(FILE_MAGIC)) return null;
    const ivStart = FILE_MAGIC.length;
    const tagStart = ivStart + IV_BYTES;
    const dataStart = tagStart + TAG_BYTES;
    const iv = blob.subarray(ivStart, tagStart);
    const tag = blob.subarray(tagStart, dataStart);
    const data = blob.subarray(dataStart);
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(`${pluginId}/${name}`, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]);
    } catch {
      return null;
    }
  }

  private measurePluginUsageBytes(pluginDir: string, excludeFilename?: string): number {
    if (!existsSync(pluginDir)) return 0;
    let total = 0;
    const overhead = FILE_MAGIC.length + IV_BYTES + TAG_BYTES;
    for (const entry of readdirSync(pluginDir)) {
      if (!entry.endsWith('.bin')) continue;
      if (excludeFilename && entry === excludeFilename) continue;
      try {
        const size = statSync(join(pluginDir, entry)).size;
        total += Math.max(0, size - overhead);
      } catch { /* ignore transient file */ }
    }
    return total;
  }

  read(pluginId: string, name: string): unknown | null {
    if (!PLUGIN_ID_REGEX.test(pluginId)) {
      this.logger?.warn('configs', `read failed: invalid plugin_id '${pluginId}'`);
      return null;
    }
    if (!CONFIG_NAME_RE.test(name)) {
      this.logger?.warn('configs', `read failed: invalid name '${name}'`);
      return null;
    }
    const pluginDir = join(this.configsDir, pluginId);
    if (!existsSync(pluginDir)) {
      this.logger?.debug('configs', `read '${pluginId}/${name}': configs dir missing`);
      return null;
    }
    const filePath = join(pluginDir, `${name}.bin`);
    if (!existsSync(filePath)) {
      this.logger?.debug('configs', `read '${pluginId}/${name}': file missing`);
      return null;
    }
    try {
      const st = statSync(filePath);
      if (st.size > MAX_CONFIG_READ_BYTES) {
        this.logger?.warn('configs', `read '${pluginId}/${name}' failed: file too large (${st.size})`);
        return null;
      }
      const blob = readFileSync(filePath);
      const plain = this.decrypt(pluginId, name, blob);
      if (!plain) {
        this.logger?.warn('configs', `read '${pluginId}/${name}' failed: decrypt`);
        return null;
      }
      return JSON.parse(plain.toString('utf8'));
    } catch {
      this.logger?.warn('configs', `read '${pluginId}/${name}' failed: not json`);
      return null;
    }
  }

  write(pluginId: string, name: string, data: unknown): void {
    const check = this.validateIds(pluginId, name);
    if (!check.ok) throw new Error(check.reason);
    const json = JSON.stringify(data === undefined ? null : data);
    if (typeof json !== 'string') {
      throw new Error('data not JSON-serializable');
    }
    const plain = Buffer.from(json, 'utf8');
    const pluginDir = join(this.configsDir, pluginId);
    if (!existsSync(pluginDir)) {
      mkdirSync(pluginDir, { recursive: true, mode: 0o700 });
    }
    const filename = `${name}.bin`;
    const otherBytes = this.measurePluginUsageBytes(pluginDir, filename);
    if (otherBytes + plain.length > PER_PLUGIN_QUOTA_BYTES) {
      throw new Error('per-plugin quota exceeded (4 MB)');
    }
    const encrypted = this.encrypt(pluginId, name, plain);
    const targetPath = join(pluginDir, filename);
    const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    writeFileSync(tmpPath, encrypted, { mode: 0o600 });
    renameSync(tmpPath, targetPath);
  }

  deletePluginConfigs(pluginId: string): void {
    if (!PLUGIN_ID_REGEX.test(pluginId)) return;
    const pluginDir = join(this.configsDir, pluginId);
    if (existsSync(pluginDir)) {
      rmSync(pluginDir, { recursive: true, force: true });
    }
  }
}

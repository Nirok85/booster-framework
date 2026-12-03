import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ResolvedPlugin } from './manifest';

export interface LaunchSecrets {
  frameworkToken: string;
  resolverName: string;
  busDispatchName: string;
  relaySecret: string;
  tabbedShellToken: string;
  keysActivate: string;
  rateAccountData: string;
  keysPurchase: string;
  friendsData: string;
  siteBindingName: string;
  siteResolverName: string;
  siteToken: string;
}

export type TokenIdentity =
  | { kind: 'framework' }
  | { kind: 'plugin'; plugin: ResolvedPlugin };

function randHex(bytes: number = 16): string {
  return randomBytes(bytes).toString('hex');
}

function randIdentifier(prefix: string): string {
  return `${prefix}_${randHex(8)}`;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export class SecretRegistry {
  readonly launch: LaunchSecrets;
  private frameworkDigest: Buffer;
  private siteTokenDigest: Buffer;
  private tabbedShellTokenDigest: Buffer;
  private readonly pluginEntries: Array<{ digest: Buffer; plugin: ResolvedPlugin }> = [];
  private readonly idToToken = new Map<string, string>();

  constructor() {
    this.launch = {
      frameworkToken: randHex(24),
      resolverName: randIdentifier('__sb_r'),
      busDispatchName: randIdentifier('__sb_b'),
      relaySecret: randHex(24),
      tabbedShellToken: randHex(24),
      keysActivate: randIdentifier('__sb_ka'),
      rateAccountData: randIdentifier('__sb_ra'),
      keysPurchase: randIdentifier('__sb_kp'),
      friendsData: randIdentifier('__sb_fd'),
      siteBindingName: randIdentifier('__sb_sn'),
      siteResolverName: randIdentifier('__sb_sr'),
      siteToken: randHex(24),
    };
    this.frameworkDigest = sha256Digest(this.launch.frameworkToken);
    this.siteTokenDigest = sha256Digest(this.launch.siteToken);
    this.tabbedShellTokenDigest = sha256Digest(this.launch.tabbedShellToken);
  }

  assignPluginTokens(plugins: readonly ResolvedPlugin[]): void {
    this.pluginEntries.length = 0;
    this.idToToken.clear();
    for (const p of plugins) {
      const tok = randHex(24);
      this.pluginEntries.push({ digest: sha256Digest(tok), plugin: p });
      this.idToToken.set(p.meta.id, tok);
    }
  }

  clearPluginTokens(): void {
    this.pluginEntries.length = 0;
    this.idToToken.clear();
  }

  getPluginToken(pluginId: string): string | undefined {
    return this.idToToken.get(pluginId);
  }

  verifySiteToken(token: unknown): boolean {
    if (typeof token !== 'string' || token.length === 0) return false;
    return timingSafeEqual(sha256Digest(token), this.siteTokenDigest);
  }

  verifyTabbedShellToken(token: unknown): boolean {
    if (typeof token !== 'string' || token.length === 0) return false;
    return timingSafeEqual(sha256Digest(token), this.tabbedShellTokenDigest);
  }

  authenticate(token: unknown): TokenIdentity | null {
    if (typeof token !== 'string' || token.length === 0) return null;
    const candidate = sha256Digest(token);
    if (timingSafeEqual(candidate, this.frameworkDigest)) {
      return { kind: 'framework' };
    }
    let matched: ResolvedPlugin | null = null;
    for (const entry of this.pluginEntries) {
      if (timingSafeEqual(candidate, entry.digest)) {
        matched = entry.plugin;
      }
    }
    if (!matched) return null;
    return { kind: 'plugin', plugin: matched };
  }
}

import { randomBytes } from 'node:crypto';
import type { ResolvedPlugin } from './manifest';

export interface LaunchSecrets {
  frameworkToken: string;
  resolverName: string;
  busDispatchName: string;
  relaySecret: string;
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

export class SecretRegistry {
  readonly launch: LaunchSecrets;
  private readonly pluginTokens = new Map<string, ResolvedPlugin>();
  private readonly idToToken = new Map<string, string>();

  constructor() {
    this.launch = {
      frameworkToken: randHex(24),
      resolverName: randIdentifier('__sb_r'),
      busDispatchName: randIdentifier('__sb_b'),
      relaySecret: randHex(24),
      keysActivate: randIdentifier('__sb_ka'),
      rateAccountData: randIdentifier('__sb_ra'),
      keysPurchase: randIdentifier('__sb_kp'),
      friendsData: randIdentifier('__sb_fd'),
      siteBindingName: randIdentifier('__sb_sn'),
      siteResolverName: randIdentifier('__sb_sr'),
      siteToken: randHex(24),
    };
  }

  assignPluginTokens(plugins: readonly ResolvedPlugin[]): void {
    this.pluginTokens.clear();
    this.idToToken.clear();
    for (const p of plugins) {
      const tok = randHex(24);
      this.pluginTokens.set(tok, p);
      this.idToToken.set(p.meta.id, tok);
    }
  }

  getPluginToken(pluginId: string): string | undefined {
    return this.idToToken.get(pluginId);
  }

  authenticate(token: unknown): TokenIdentity | null {
    if (typeof token !== 'string' || token.length === 0) return null;
    if (token === this.launch.frameworkToken) {
      return { kind: 'framework' };
    }
    const plugin = this.pluginTokens.get(token);
    if (!plugin) return null;
    return { kind: 'plugin', plugin };
  }
}

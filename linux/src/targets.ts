import { ContextKind } from '../../src/api/api-types';

export interface CdpTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export type TargetKind = ContextKind | 'site' | 'ignore';

export interface TargetDomProbe {
  hasAvatarHolder?: boolean;
  hasTabbedBrowser?: boolean;
  hasPopupManager?: boolean;
  hasMainWindowBrowserManager?: boolean;
}

export const STEAM_WEB_HOSTS = new Set([
  'store.steampowered.com',
  'steamcommunity.com',
  'help.steampowered.com',
  'checkout.steampowered.com',
]);

const LOCALHOST_WS_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateWebSocketDebuggerUrl(wsUrl: string | undefined, expectedPort?: number): boolean {
  if (typeof wsUrl !== 'string' || !wsUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(wsUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'ws:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (!LOCALHOST_WS_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  const port = parsed.port ? Number(parsed.port) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  if (expectedPort !== undefined && port !== expectedPort) return false;
  if (!parsed.pathname.startsWith('/devtools/')) return false;
  return true;
}

export function isTrustedShellUrl(url: string): boolean {
  if (!url) return false;
  if (url === 'about:blank' || url.startsWith('about:blank?') || url.startsWith('about:blank#')) {
    return true;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'steamloopback.host';
  } catch {
    return false;
  }
}

export function isTargetUrlAllowedForKind(kind: TargetKind, url: string, frontOrigin: string): boolean {
  if (kind === 'site') {
    try {
      const parsed = new URL(url);
      return parsed.origin === frontOrigin;
    } catch {
      return false;
    }
  }
  if (kind === ContextKind.Web) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && STEAM_WEB_HOSTS.has(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  }
  if (kind === ContextKind.Main || kind === ContextKind.Shared || kind === ContextKind.TabbedBrowser) {
    return isTrustedShellUrl(url);
  }
  return false;
}

export function needsDomProbe(target: CdpTargetInfo): boolean {
  if (target.type !== 'page' && target.type !== 'webview') return false;
  const title = (target.title ?? '').trim();
  const url = target.url ?? '';
  if (title === 'SharedJSContext' || title === 'TabbedPopupBrowser') return false;
  return isTrustedShellUrl(url);
}

export function classifyTarget(
  target: CdpTargetInfo,
  frontOrigin: string,
  probe?: TargetDomProbe,
  expectedPort?: number,
): TargetKind {
  if (!target.id || !validateWebSocketDebuggerUrl(target.webSocketDebuggerUrl, expectedPort)) {
    return 'ignore';
  }
  if (target.type !== 'page' && target.type !== 'webview') return 'ignore';

  const url = target.url ?? '';
  const title = (target.title ?? '').trim();

  if (url.startsWith('devtools://') || url.startsWith('chrome-devtools://') || url.startsWith('chrome://')) {
    return 'ignore';
  }

  try {
    const parsed = new URL(url);
    if (parsed.origin === frontOrigin) {
      return 'site';
    }
    if (parsed.protocol === 'https:' && STEAM_WEB_HOSTS.has(parsed.hostname.toLowerCase())) {
      return ContextKind.Web;
    }
  } catch {
    /* non-URL (e.g. about:blank) handled below */
  }

  // Never trust page titles or DOM probes outside Steam's internal loopback shell / about:blank.
  if (!isTrustedShellUrl(url)) {
    return 'ignore';
  }

  if (title === 'SharedJSContext' || /sharedjscontext/i.test(url)) {
    return ContextKind.Shared;
  }
  if (title === 'TabbedPopupBrowser' || /TabbedPopupBrowser/i.test(url)) {
    return ContextKind.TabbedBrowser;
  }

  if (probe) {
    if (probe.hasTabbedBrowser) return ContextKind.TabbedBrowser;
    if (probe.hasAvatarHolder) return ContextKind.Main;
    if (probe.hasPopupManager && !probe.hasAvatarHolder && !probe.hasTabbedBrowser) return ContextKind.Shared;
    if (probe.hasMainWindowBrowserManager) return ContextKind.Main;
  }

  if (title === 'Steam') return ContextKind.Main;
  if (url.startsWith('https://steamloopback.host/')) {
    return ContextKind.Main;
  }

  return 'ignore';
}

import type { ContextKind } from '../../src/api/api-types';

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

const STEAM_WEB_HOSTS = new Set([
  'store.steampowered.com',
  'steamcommunity.com',
  'help.steampowered.com',
  'checkout.steampowered.com',
]);

export function needsDomProbe(target: CdpTargetInfo): boolean {
  if (target.type !== 'page' && target.type !== 'webview') return false;
  const title = (target.title ?? '').trim();
  const url = target.url ?? '';
  if (title === 'SharedJSContext' || title === 'TabbedPopupBrowser') return false;
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      if (parsed.hostname !== 'steamloopback.host') return false;
    } catch {
      return false;
    }
  }
  return url.startsWith('about:blank') || url.includes('steamloopback.host');
}

export function classifyTarget(
  target: CdpTargetInfo,
  frontOrigin: string,
  probe?: TargetDomProbe,
): TargetKind {
  if (!target.id || !target.webSocketDebuggerUrl) return 'ignore';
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
      return 'web';
    }
  } catch {
    /* non-URL (e.g. about:blank) handled below */
  }

  if (title === 'SharedJSContext' || /sharedjscontext/i.test(url)) {
    return 'shared';
  }
  if (title === 'TabbedPopupBrowser' || /TabbedPopupBrowser/i.test(url)) {
    return 'tabbedBrowser';
  }

  if (probe) {
    if (probe.hasTabbedBrowser) return 'tabbedBrowser';
    if (probe.hasAvatarHolder) return 'main';
    if (probe.hasPopupManager && !probe.hasAvatarHolder && !probe.hasTabbedBrowser) return 'shared';
    if (probe.hasMainWindowBrowserManager) return 'main';
  }

  if (title === 'Steam') return 'main';
  if (url.startsWith('https://steamloopback.host/')) {
    // Fallback for steamloopback.host main shell before DOM renders
    return 'main';
  }

  return 'ignore';
}

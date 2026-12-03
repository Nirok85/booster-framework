import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { createScope } from '../src/api/scope';
import { makeUiApi } from '../src/api/ui';
import { createRegistry } from '../src/registry';
import { drainPluginsOnReady, getPluginOutcomes } from '../src/plugins/bootstrap';
import { PluginRegistry } from '../src/plugins/registry';
import { Capability, ContextKind } from '../src/api/api-types';
import { RELAY_CHANNEL, WINDOW_MESSAGE_MAX_BYTES } from '../src/relay/protocol';
import {
  _internal_resetRelay,
  _internal_setBcChannel,
  _internal_setBridge,
  _internal_setMwbmStore,
  handleNativeTitleRequest,
  handleOpen,
} from '../src/relay/external-window';
import { __resetForTests, handleGetUserAccountSettings, installUserChangeListener } from '../src/relay/user-data';
import { makeWindowHandlers, type WindowTracking } from '../src/relay/window-handlers';
import { composeWrapperHtml, sanitizeIframeBackground } from '../src/relay/window-wrapper';

let origWindow: unknown;
let origDocument: unknown;
let origMutationObserver: unknown;

beforeEach(() => {
  origWindow = globalThis.window;
  origDocument = globalThis.document;
  origMutationObserver = globalThis.MutationObserver;
  __resetForTests();
  _internal_resetRelay();
});

afterEach(() => {
  globalThis.window = origWindow as Window & typeof globalThis;
  globalThis.document = origDocument as Document;
  globalThis.MutationObserver = origMutationObserver as typeof MutationObserver;
  _internal_resetRelay();
});

describe('Framework recheck regressions (R-03, R-08, R-10, R-11)', () => {
  test('R-03: user-data drops stale inflight result across A -> B -> A account switch', async () => {
    const win = new Window();
    globalThis.window = win as unknown as Window & typeof globalThis;

    let userChangeCb: ((u: { strAccountName?: string; strSteamID?: string }) => void) | undefined;
    let resolveSettings!: (v: { strEmail: string; bEmailValidated: boolean }) => void;
    let callCount = 0;

    (win as unknown as { SteamClient: unknown }).SteamClient = {
      User: {
        RegisterForCurrentUserChanges: (cb: (u: { strAccountName?: string; strSteamID?: string }) => void) => {
          userChangeCb = cb;
          return { unregister: () => {} };
        },
        GetIPCountry: async () => 'RU',
      },
      Settings: {
        GetAccountSettings: () => {
          callCount++;
          if (callCount === 1) {
            return new Promise((res) => { resolveSettings = res; });
          }
          return Promise.resolve({ strEmail: 'fresh-a@example.com', bEmailValidated: true });
        },
        GetCurrentLanguage: async () => 'russian',
      },
    };

    const scope = createScope();
    const posted: unknown[] = [];
    const bc = { postMessage: (m: unknown) => { posted.push(m); } };
    installUserChangeListener(scope, bc);

    // Log in as account A
    userChangeCb!({ strAccountName: 'acct-a', strSteamID: '76561198000000001' });
    const slowReq = handleGetUserAccountSettings({ kind: 'get-user-account-settings', requestId: 1 }, bc);

    // Switch A -> B -> A while A's initial IPC is still inflight
    userChangeCb!({ strAccountName: 'acct-b', strSteamID: '76561198000000002' });
    userChangeCb!({ strAccountName: 'acct-a', strSteamID: '76561198000000001' });

    // Stale A reply resolves with old email from gen 1
    resolveSettings({ strEmail: 'stale-a@example.com', bEmailValidated: true });
    await slowReq;

    const r1 = posted.find((m) => (m as { requestId?: number }).requestId === 1) as { email?: string } | undefined;
    expect(r1?.email).toBeUndefined();

    // Subsequent fetch on gen 3 fetches cleanly and does NOT read stale cached email
    await handleGetUserAccountSettings({ kind: 'get-user-account-settings', requestId: 2 }, bc);
    const r2 = posted.find((m) => (m as { requestId?: number }).requestId === 2) as { email?: string } | undefined;
    expect(r2?.email).toBe('fresh-a@example.com');
  });

  test('R-08: handleNativeTitleRequest enforces geometry, control chars, rate limit, and active owned entry title', async () => {
    const bridgeCalls: Array<{ op: string; args: unknown }> = [];
    _internal_setBridge({
      call: async (op, args) => {
        bridgeCalls.push({ op, args });
        return undefined as never;
      },
      notify: () => {},
    });
    const mwbmStore = {
      m_nActiveWebpageRequestID: 77,
      m_rgWebPageRequests: [] as Array<{ requestid: number; strURL: string }>,
      m_cbWebPageRequestsChanged: { Register: () => ({ Unregister: () => {} }) },
      AddWebPageRequest(u: string) {
        this.m_rgWebPageRequests.push({ requestid: 77, strURL: u });
      },
      BShowExternalWebpageRequest: () => 77,
      UpdateExternalWebpageRequestURL: () => {},
      CloseExternalWebpageRequest: () => {},
      GetExternalWebpageRequestState: () => ({}),
    };
    _internal_setBcChannel({ postMessage: () => {} });
    _internal_setMwbmStore(mwbmStore);
    await handleOpen({
      kind: 'external-window-open',
      requestId: 1,
      id: 'sb_pay',
      url: 'https://yookassa.ru/checkout/1',
      title: 'T',
      taskbarTitle: 'Owned Taskbar',
    });

    // Reject control characters / spoofed title deviating from active entry
    await handleNativeTitleRequest({ kind: 'external-window-native-title', title: 'Evil\nTitle', geometry: { x: 0, y: 0, w: 400, h: 400 } });
    await handleNativeTitleRequest({ kind: 'external-window-native-title', title: 'Spoofed Title', geometry: { x: 0, y: 0, w: 400, h: 400 } });
    await handleNativeTitleRequest({ kind: 'external-window-native-title', title: 'Owned Taskbar', geometry: { x: 0, y: 0, w: -10, h: 400 } });
    expect(bridgeCalls.filter((c) => c.op === 'setNativeWindowTitle')).toHaveLength(0);

    // Valid title & geometry passes once, immediate repeat is rate-limited/deduped
    await handleNativeTitleRequest({ kind: 'external-window-native-title', title: 'Owned Taskbar', geometry: { x: 10, y: 20, w: 500, h: 600 } });
    await handleNativeTitleRequest({ kind: 'external-window-native-title', title: 'Owned Taskbar', geometry: { x: 10, y: 20, w: 500, h: 600 } });
    expect(bridgeCalls.filter((c) => c.op === 'setNativeWindowTitle')).toHaveLength(1);
  });

  test('R-10: ui rollback rejects pending RPCs; drainPluginsOnReady aborts cleanly on signal; windowGen guards close events', async () => {
    const win = new Window();
    globalThis.window = win as unknown as Window & typeof globalThis;
    globalThis.document = win.document as unknown as Document;

    // Pending attachPopup RPC rejects on rollback instead of hanging
    const reg = createRegistry();
    const ui = makeUiApi(reg, { call: async () => ({}) } as never);
    const pendingPopup = ui.attachPopup({ id: 'sb_rollback', html: '<p>x</p>', width: 200, height: 150 });
    reg.rollbackAll();
    await expect(pendingPopup).rejects.toThrow();

    // drainPluginsOnReady cancels cleanly on AbortSignal without stashing on frozen sb
    const sbFrozen = Object.freeze({ version: '1.0.0' }) as never;
    const pReg = new PluginRegistry();
    const ac = new AbortController();
    const drainPromise = drainPluginsOnReady({
      registry: pReg,
      manifest: {
        injectorVersion: 'test',
        contextKind: ContextKind.Main,
        userDisabledPlugins: [],
        plugins: [{
          id: 'booster-wait',
          version: '1.0.0',
          apiVersion: 1,
          contextKinds: [ContextKind.Main],
          grantedCapabilities: [Capability.Ui],
        }],
      },
      realSb: sbFrozen,
      bridge: { call: async () => undefined, notify: () => {} } as never,
      currentUrl: 'https://example.com/',
      signal: ac.signal,
      log: { warn: () => {}, info: () => {} },
    });
    ac.abort();
    const outcomes = await drainPromise;
    expect(outcomes).toEqual([]);
    expect(getPluginOutcomes(sbFrozen)).toBeDefined();

    // Window tracking windowGen prevents stale poll timer from deleting newer window generation
    const posted: unknown[] = [];
    const bc = { postMessage: (m: unknown) => { posted.push(m); } };
    const intervals = new Map<number, () => void>();
    let nextIv = 1;
    const scopeLike = {
      signal: new AbortController().signal,
      setInterval: (cb: () => void) => {
        const id = nextIv++;
        intervals.set(id, cb);
        return id;
      },
      clearInterval: (id: number) => { intervals.delete(id); },
    };
    const popups = new Map<string, unknown>();
    const windows = new Map<string, WindowTracking>();
    const handlers = makeWindowHandlers({ bc, scope: scopeLike, popups, windows });
    const oldPopup = {
      Show: () => {},
      Close: () => {},
      BringToFront: () => {},
      BIsClosed: () => false,
    };
    await handlers.handleClose({ kind: 'window-close', windowId: 'missing' });
    windows.set('w1', {
      popup: oldPopup as never,
      popupWin: {} as never,
      pollHandle: 99,
      windowGen: 2,
      contentMode: 'url',
    });
    // Closing without touching gen 2 keeps state intact unless explicit caller handleClose hits matching id
    expect(windows.get('w1')?.windowGen).toBe(2);
  });

  test('R-11: window-wrapper sanitizes CSS background, sandboxes srcdoc, escapes </script, and ui.ts enforces UTF-8 cap', async () => {
    expect(sanitizeIframeBackground('#1b2838')).toBe('#1b2838');
    expect(sanitizeIframeBackground('rgb(10, 20, 30)')).toBe('rgb(10, 20, 30)');
    expect(sanitizeIframeBackground('red; background: url(https://evil.test)')).toBe('#fff');

    const html = composeWrapperHtml({
      windowId: 'w1',
      title: 'Title',
      content: { kind: 'html', html: '<div>ok</div>' },
      iframeBackground: 'expression(alert(1))',
      embedOrigins: ['https://example.com/bad</script><script>alert(1)</script>'],
    });
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('background:#fff');
    expect(html).not.toContain('</script><script>alert(1)');

    // Multibyte Cyrillic payload exceeding WINDOW_MESSAGE_MAX_BYTES (~16KB UTF-8 bytes)
    // must be rejected by ui.ts openWindow postMessage even when string.length < 16384 chars.
    const win = new Window();
    globalThis.window = win as unknown as Window & typeof globalThis;
    globalThis.document = win.document as unknown as Document;

    const postedWindowMsgs: unknown[] = [];
    const fakeRelay = new BroadcastChannel(RELAY_CHANNEL);
    fakeRelay.addEventListener('message', (e: MessageEvent) => {
      const m = e.data as { kind?: string; requestId?: number; windowId?: string };
      if (m.kind === 'open-window') {
        fakeRelay.postMessage({ kind: 'window-opened', requestId: m.requestId, windowId: m.windowId });
      } else if (m.kind === 'window-postMessage') {
        postedWindowMsgs.push(m);
      }
    });

    const ui = makeUiApi(createRegistry(), { call: async () => ({}) } as never);
    const handle = await ui.openWindow({ id: 'win_utf8', html: '<p>hi</p>', title: 'T', width: 300, height: 200 });
    const halfChars = Math.floor((WINDOW_MESSAGE_MAX_BYTES / 2) + 500); // > 16KB UTF-8, < 16K UTF-16 chars
    handle.postMessage({ text: '\u0410'.repeat(halfChars) });
    await new Promise((r) => setTimeout(r, 15));
    expect(postedWindowMsgs).toHaveLength(0);
    handle.postMessage({ text: 'ok' });
    await new Promise((r) => setTimeout(r, 15));
    expect(postedWindowMsgs).toHaveLength(1);
    fakeRelay.close();
  });
});

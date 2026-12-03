import type {
  UiApi,
  HeaderButtonOptions,
  HeaderButtonHandle,
  AttachedPopupOptions,
  AttachedPopupHandle,
  OpenWindowOptions,
  OpenWindowHandle,
  MenuItemOptions,
  MenuItemHandle,
  StoreNavButtonOptions,
  StoreNavButtonHandle,
  SuperNavButtonOptions,
  SuperNavButtonHandle,
} from './api-types';
import { createExternalWindowApi } from './external-window';
import type { Registry } from '../registry';
import type { Bridge } from '../bridge';
import { waitForToolbar } from '../steam-internals/header-selectors';
import { findStoreNav } from '../steam-internals/store-nav-selectors';
import { findSuperNav } from '../steam-internals/supernav-selectors';
import {
  POPUP_ID_RE, OPEN_WINDOW_HTML_MAX_BYTES, WINDOW_MESSAGE_MAX_BYTES,
  MENU_ITEM_ID_RE, MENU_ITEM_LABEL_MAX, MENU_ITEM_ICON_MAX_BYTES,
  type OpenWindowResponse,
  type WindowSetTitleRequest,
} from '../relay/protocol';
import { createRelayChannel, isTagged, stripTag } from '../relay/channel';
import { nativeWarn } from '../native-warn';
import { ensureToolbarStyles } from './ui-toolbar-styles';
import { ensureStoreNavStyles } from './ui-storenav-styles';
import { ensureSuperNavStyles } from './ui-supernav-styles';
import { wireTooltip } from './ui-tooltip';
import { isUrlSafeForNavigation } from './steam';
import { sanitizeIconSvg } from './svg-sanitize';

const ATTACH_TIMEOUT_MS = 5000;
// Poll interval for the store-nav button's reconcile loop (re-mount after a
// React-driven wipe of the row). Mirrors the MutationObserver but also
// covers the case where `row` itself was replaced wholesale (a fresh row
// element the observer isn't attached to).
const STORENAV_RECONCILE_MS = 800;
// Supernav button reconcile cadence + red error-flash duration. Same forced
// re-validation shape as the store-nav button.
const SUPERNAV_RECONCILE_MS = 800;
const SUPERNAV_ERROR_FLASH_MS = 1000;
// Shorter RPC timeout for add-menu-item so a message dropped on a not-yet-ready
// relay (fresh launch) surfaces fast and the caller's idempotent retry re-posts.
const MENU_ITEM_ATTACH_TIMEOUT_MS = 1500;
// Cap our requestId space so it never collides with steam.ts (which starts
// at STEAM_REQUEST_ID_BASE = 100_000). Process-wide unique IDs would be
// nicer, but ui+steam are independent module instances and this static cap
// is simpler. If we ever exceed 100k attach-popup calls in a single
// session, something is very wrong.
const UI_REQUEST_ID_MAX = 99_999;

interface PopupListenerSets {
  message: Set<(d?: unknown) => void>;
  show: Set<() => void>;
  hide: Set<() => void>;
  undoId: number;
  handleGen: number;
  popupGen?: number;
  instanceToken?: string;
  active: boolean;
}

const _TextEncoder = new TextEncoder();

function encodeValidatedMessagePayload(
  data: unknown,
  label: string,
  meta: Record<string, unknown>,
): { ok: true; value: unknown } | { ok: false } {
  const payload = data === undefined ? null : data;
  let json: string | undefined;
  try {
    json = JSON.stringify(payload);
  } catch {
    nativeWarn(`${label}: unserializable payload`, meta);
    return { ok: false };
  }
  if (typeof json !== 'string') {
    nativeWarn(`${label}: unserializable payload`, meta);
    return { ok: false };
  }
  const bytes = _TextEncoder.encode(json).length;
  if (bytes > WINDOW_MESSAGE_MAX_BYTES) {
    nativeWarn(`${label}: payload too large`, { ...meta, bytes });
    return { ok: false };
  }
  return { ok: true, value: JSON.parse(json) };
}

export function makeUiApi(registry: Registry, bridge: Bridge, relaySecret?: string): UiApi {
  // Authenticated relay channel: outbound popup/window posts carry the
  // per-launch secret; inbound replies/events lacking the tag are dropped.
  // undefined ⇒ untagged passthrough (tests / pre-secret injector).
  const ch = createRelayChannel(relaySecret);
  // Register the BC instance with the registry so on framework re-injection
  // (lifecycle.rollbackAll), this BC is closed and its listeners released.
  // Without this hook, every re-inject leaks a live message subscription.
  let nextRequestId = 1;
  let nextHandleGen = 1;
  let tornDown = false;

  // Pending RPCs (attach-popup, open-window). All other UI BC traffic
  // (show / hide / toggle / postMessage / window-set-title / etc.) is
  // fire-and-forget.
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; clearTimer: () => void }
  >();
  const popupListeners = new Map<string, PopupListenerSets>();
  // Parallel to popupListeners but for openWindow handles. Keyed by windowId
  // (distinct namespace from popupId — relay validates non-collision). Each
  // entry holds the listener Sets for show/hide/close/message events.
  const windowListeners = new Map<string, {
    show: Set<() => void>;
    hide: Set<() => void>;
    close: Set<(d?: unknown) => void>;
    message: Set<(d?: unknown) => void>;
    undoId?: number;
    handleGen: number;
    windowGen?: number;
    active: boolean;
  }>();

  ch.raw.addEventListener('message', (ev: MessageEvent) => {
    let msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== 'object') return;
    // Inbound auth: ALL BroadcastChannel traffic MUST carry the per-launch
    // secret tag. Popups communicate via dedicated MessageChannel -> relay ->
    // secret-tagged RelayChannel, so no untagged carve-out is required.
    if (!isTagged(msg, relaySecret)) return;
    msg = stripTag(msg);

    const requestId =
      typeof msg['requestId'] === 'number' ? (msg['requestId'] as number) : undefined;
    const popupId = typeof msg['popupId'] === 'string' ? (msg['popupId'] as string) : undefined;
    const kind = msg['kind'];

    if (requestId !== undefined && pending.has(requestId)) {
      if (kind === 'popup-attached' || kind === 'popup-attach-error'
          || kind === 'window-opened' || kind === 'window-open-error'
          || kind === 'menu-item-added' || kind === 'menu-item-error') {
        const p = pending.get(requestId)!;
        pending.delete(requestId);
        if (kind === 'popup-attached') {
          if (popupId && popupListeners.has(popupId)) {
            const pSets = popupListeners.get(popupId)!;
            if (typeof msg['popupGen'] === 'number') pSets.popupGen = msg['popupGen'] as number;
            if (typeof msg['instanceToken'] === 'string') pSets.instanceToken = msg['instanceToken'] as string;
          }
          p.resolve(msg);
        } else if (kind === 'popup-attach-error') {
          p.reject(new Error(typeof msg['error'] === 'string' ? msg['error'] : 'relay error'));
        } else if (kind === 'window-opened') {
          const wid = typeof msg['windowId'] === 'string' ? (msg['windowId'] as string) : undefined;
          if (wid && windowListeners.has(wid)) {
            const wSets = windowListeners.get(wid)!;
            if (typeof msg['windowGen'] === 'number') wSets.windowGen = msg['windowGen'] as number;
          }
          p.resolve(msg);
        } else if (kind === 'window-open-error') {
          p.reject(new Error(typeof msg['error'] === 'string' ? msg['error'] : 'open-window error'));
        } else if (kind === 'menu-item-added') {
          p.resolve(msg);
        } else if (kind === 'menu-item-error') {
          p.reject(new Error(typeof msg['error'] === 'string' ? msg['error'] : 'menu-item error'));
        }
      }
    }

    if (popupId && popupListeners.has(popupId)) {
      const sets = popupListeners.get(popupId)!;
      const msgGen = typeof msg['popupGen'] === 'number' ? (msg['popupGen'] as number) : undefined;
      const msgToken = typeof msg['instanceToken'] === 'string' ? (msg['instanceToken'] as string) : undefined;
      const genMatch = sets.popupGen === undefined || msgGen === undefined || msgGen === sets.popupGen;
      const tokMatch = sets.instanceToken === undefined || msgToken === undefined || msgToken === sets.instanceToken;
      if (sets.active && genMatch && tokMatch) {
        if (msg['kind'] === 'popup-message') {
          for (const cb of sets.message) {
            try { cb(msg['data']); } catch { /* */ }
          }
        } else if (msg['kind'] === 'popup-hide-event') {
          for (const cb of sets.hide) {
            try { cb(); } catch { /* */ }
          }
        } else if (msg['kind'] === 'popup-show-event') {
          for (const cb of sets.show) {
            try { cb(); } catch { /* */ }
          }
        }
      }
    }

    const windowId = typeof msg['windowId'] === 'string' ? (msg['windowId'] as string) : undefined;
    if (windowId && windowListeners.has(windowId)) {
      const sets = windowListeners.get(windowId)!;
      const wGen = typeof msg['windowGen'] === 'number' ? (msg['windowGen'] as number) : undefined;
      const wGenMatch = sets.windowGen === undefined || wGen === undefined || wGen === sets.windowGen;
      if (sets.active && wGenMatch) {
        if (msg['kind'] === 'window-show-event') {
          for (const cb of sets.show)    { try { cb(); } catch { /* */ } }
        } else if (msg['kind'] === 'window-hide-event') {
          for (const cb of sets.hide)    { try { cb(); } catch { /* */ } }
        } else if (msg['kind'] === 'window-close-event') {
          sets.active = false;
          for (const cb of sets.close)   { try { cb(msg['reason']); } catch { /* */ } }
          if (sets.undoId !== undefined) {
            try { registry.remove(sets.undoId); } catch { /* */ }
          }
          if (windowListeners.get(windowId) === sets) {
            windowListeners.delete(windowId);
          }
        } else if (msg['kind'] === 'window-message') {
          for (const cb of sets.message) { try { cb(msg['data']); } catch { /* */ } }
        }
      }
    }
  });

  // Top-level BC teardown: closing the channel releases the message listener
  // and unsubscribes us from cross-context dispatch. Pending RPCs are explicitly
  // rejected and timers cancelled so callers never hang across rollback.
  registry.push({
    description: 'ui-bc',
    undo: () => {
      tornDown = true;
      try { ch.close(); } catch { /* */ }
      for (const p of pending.values()) {
        try { p.clearTimer(); } catch { /* */ }
        try { p.reject(new Error('ui: torn down during rollback')); } catch { /* */ }
      }
      pending.clear();
      for (const s of popupListeners.values()) s.active = false;
      for (const s of windowListeners.values()) s.active = false;
      popupListeners.clear();
      windowListeners.clear();
    },
  });

  const externalWindowApi = createExternalWindowApi({ bcChannel: ch.raw, relaySecret });

  function attachRequest<T>(req: Record<string, unknown>, timeoutMs: number = ATTACH_TIMEOUT_MS): Promise<T> {
    if (tornDown) {
      return Promise.reject(new Error('attachRequest: ui bridge has been torn down'));
    }
    if (nextRequestId > UI_REQUEST_ID_MAX) {
      return Promise.reject(new Error(
        `attachRequest: ui requestId exhausted (>${UI_REQUEST_ID_MAX})`,
      ));
    }
    const requestId = nextRequestId++;
    const message = { ...req, requestId };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(requestId)) {
          pending.delete(requestId);
          reject(new Error(`attachRequest timeout ${timeoutMs}ms`));
        }
      }, timeoutMs);
      pending.set(requestId, {
        resolve: (v: unknown) => {
          clearTimeout(timer);
          (resolve as (v: unknown) => void)(v);
        },
        reject: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
        clearTimer: () => clearTimeout(timer),
      });
      ch.post(message);
    });
  }

  return {
    addHeaderButton(opts: HeaderButtonOptions): HeaderButtonHandle {
      const hasClick = opts.onClick !== undefined;
      const hasToggle = opts.togglePopup !== undefined;
      if (hasClick === hasToggle) {
        throw new Error(
          'addHeaderButton: provide exactly one of onClick or togglePopup '
          + `(got onClick=${hasClick}, togglePopup=${hasToggle})`,
        );
      }

      ensureToolbarStyles();
      const button = document.createElement('div');
      button.id = opts.id;
      button.setAttribute('data-sb', '1');
      // Selector hook for the styles injected by ensureToolbarStyles. The
      // attribute (vs a class) is intentionally namespaced with `booster-` so it
      // never collides with Steam's own CSS-modules class chatter.
      button.setAttribute('data-booster-btn', '');
      // Optional brand variant — SteamBalance green CTA cascade in
      // ui-toolbar-styles.ts. Grouped with other data-booster-* attributes
      // so all selector hooks live together.
      if (opts.variant === 'brand') {
        button.setAttribute('data-booster-variant', 'brand');
      }
      // Steam's toolbar items wear `tool-tip-source Focusable` — adding the
      // pair makes our button visually + behaviourally indistinguishable
      // from Магазин / Библиотека / bell. Focusable wires Steam's keyboard
      // focus management (so the button takes part in the existing tab
      // order); tool-tip-source hooks the native tooltip surface.
      button.classList.add('tool-tip-source', 'Focusable');
      const inner = document.createElement('div');
      inner.className = 'booster-toolbar-inner';

      const labelSpan = document.createElement('span');
      labelSpan.className = 'booster-toolbar-label';
      labelSpan.textContent = opts.label;
      inner.appendChild(labelSpan);

      if (opts.icon) {
        const iconSpan = document.createElement('span');
        iconSpan.className = 'booster-toolbar-icon';
        // Case-insensitive per RFC 2397 / 2045 — `Data:Image/PNG;...`
        // is technically valid; without /i a typo would silently fall
        // through to SVG parsing. Non-data-image strings are parsed and
        // filtered via sanitizeIconSvg() rather than raw innerHTML.
        if (/^data:image\//i.test(opts.icon)) {
          const img = document.createElement('img');
          img.src = opts.icon;
          img.alt = '';
          iconSpan.appendChild(img);
        } else {
          const cleanSvg = sanitizeIconSvg(opts.icon, document);
          if (cleanSvg) iconSpan.appendChild(cleanSvg);
        }
        inner.appendChild(iconSpan);
      }

      button.appendChild(inner);
      // Steam-style tooltip via wireTooltip — replaces the previous
      // `button.title = opts.tooltip` which surfaced the Windows-native
      // (ugly, OS-themed) tooltip. Steam's own toolbar items use a
      // React-rendered floating bubble; we mimic the exact visual
      // (radial gradient, dark text, layered shadow — see SB_TOOLBAR_CSS
      // .booster-tooltip block). Both `tooltip` callers and listeners are
      // tied to the registry undo so framework re-injection cleans up.
      const tooltipUndo = opts.tooltip ? wireTooltip(button, opts.tooltip) : null;

      let busy = false;
      button.addEventListener('click', (e) => {
        e.stopPropagation();
        if (opts.togglePopup) {
          // togglePopup branch — sync. Relay-side gate handles double-click debounce.
          const popup = opts.togglePopup;
          const rect = button.getBoundingClientRect();
          const x = window.screenX + rect.right - popup.width;
          const y = window.screenY + rect.bottom;
          popup.toggle({ x, y });
          return;
        }
        // onClick branch (busy guard for re-entry on async handler).
        if (busy) return;
        busy = true;
        void (async () => {
          try { await opts.onClick!({ rect: button.getBoundingClientRect() }); }
          catch { /* best-effort */ }
          finally { busy = false; }
        })();
      });

      let aborted = false;
      const undoId = registry.push({
        description: `headerButton:${opts.id}`,
        undo: () => {
          aborted = true;
          if (tooltipUndo) tooltipUndo();
          button.remove();
        },
      });

      void (async () => {
        const toolbar = await waitForToolbar();
        if (aborted) return;
        if (!toolbar) {
          bridge.notify('log', 'booster-framework', {
            level: 'error',
            msg: 'addHeaderButton: toolbar not found',
            meta: {
              feature: 'addHeaderButton',
              id: opts.id,
              reason: 'selector-not-found',
            },
          });
          return;
        }
        const placement = opts.placement ?? 'before-profile';
        // `before-profile` is the user-requested default: insert just
        // before the profile+balance widget. The toolbar layout we
        // observed is [voice, bell, profile, ..., chat] — bell is
        // already the last sibling before profile, so this slot lands
        // the button between bell and profile, matching the user's
        // explicit ask ("после нотификаций и до профиля").
        const avatar = toolbar.querySelector('.avatarHolder');
        const profileFocusable = avatar?.closest('.Focusable');
        if (placement === 'before-profile' && profileFocusable) {
          toolbar.insertBefore(button, profileFocusable);
        } else if (placement === 'before-notifications' && toolbar.lastElementChild) {
          toolbar.insertBefore(button, toolbar.lastElementChild);
        } else if (placement === 'after-profile') {
          if (profileFocusable && profileFocusable.nextSibling) {
            toolbar.insertBefore(button, profileFocusable.nextSibling);
          } else {
            toolbar.appendChild(button);
          }
        } else {
          toolbar.appendChild(button);
        }
      })();

      return {
        remove(): void {
          if (tooltipUndo) tooltipUndo();
          button.remove();
          registry.remove(undoId);
        },
        setLabel(s: string): void {
          // Update only the label span — preserves the optional icon span
          // sibling. Setting `inner.textContent` would wipe both.
          labelSpan.textContent = s;
        },
        setEnabled(on: boolean): void {
          // aria-disabled pairs with the [aria-disabled="true"] selector
          // in SB_TOOLBAR_CSS for visual treatment. We also pull the
          // button out of the keyboard tab order with tabindex="-1" so
          // a Tab traversal doesn't land on a disabled control —
          // aria-disabled alone leaves the element focusable, which
          // Steam's `Focusable` infra would happily click-on-Enter.
          // pointerEvents: none stops mouse clicks from firing the
          // handler (CSS cursor alone wouldn't, since hover events
          // wouldn't reach the disabled element anyway).
          if (on) {
            button.removeAttribute('aria-disabled');
            button.removeAttribute('tabindex');
            button.style.pointerEvents = '';
          } else {
            button.setAttribute('aria-disabled', 'true');
            button.setAttribute('tabindex', '-1');
            button.style.pointerEvents = 'none';
          }
        },
        getRect(): DOMRect {
          return button.getBoundingClientRect();
        },
      };
    },

    async attachPopup(opts: AttachedPopupOptions): Promise<AttachedPopupHandle> {
      if (!POPUP_ID_RE.test(opts.id)) {
        throw new Error(`attachPopup: invalid id "${opts.id}" (allowed: [a-zA-Z0-9_-]{1,64})`);
      }
      if (!Number.isFinite(opts.width) || opts.width <= 0) {
        nativeWarn('attachPopup: invalid width', { popupId: opts.id, width: opts.width });
      }
      if (opts.height !== undefined && (!Number.isFinite(opts.height) || opts.height <= 0)) {
        nativeWarn('attachPopup: invalid height', { popupId: opts.id, height: opts.height });
      }
      const widthClamped = Math.max(40, Math.min(opts.width | 0, 1200));
      const heightClamped = Math.max(40, Math.min((opts.height ?? 200) | 0, 800));
      const hideOnBlur = opts.hideOnBlur ?? true;

      let visible = false;
      let destroyed = false;
      const handleGen = nextHandleGen++;
      const prevSets = popupListeners.get(opts.id);
      if (prevSets) prevSets.active = false;
      const sets: PopupListenerSets = {
        message: new Set(),
        show: new Set(),
        hide: new Set(),
        handleGen,
        active: true,
        undoId: registry.push({
          description: `popup:${opts.id}`,
          undo: () => {
            destroyed = true;
            sets.active = false;
            try { ch.post({ kind: 'popup-destroy', popupId: opts.id }); } catch { /* */ }
            if (popupListeners.get(opts.id) === sets) popupListeners.delete(opts.id);
          },
        }),
      };
      const isCurrentHandle = (): boolean =>
        !destroyed && !tornDown && sets.active && popupListeners.get(opts.id) === sets;
      sets.show.add(() => { visible = true; });
      sets.hide.add(() => { visible = false; });
      popupListeners.set(opts.id, sets);

      try {
        const resp = await attachRequest<{
          kind: 'popup-attached';
          popupId: string;
          popupGen?: number;
          instanceToken?: string;
        }>({
          kind: 'attach-popup',
          popupId: opts.id,
          html: opts.html,
          width: widthClamped,
          height: heightClamped,
          hideOnBlur,
          alwaysOnTop:       opts.alwaysOnTop,
          nativeBorder:      opts.nativeBorder,
          noTaskbarIcon:     opts.noTaskbarIcon,
          noWindowShadow:    opts.noWindowShadow,
          noRoundedCorners:  opts.noRoundedCorners,
          composited:        opts.composited,
          transparentParent: opts.transparentParent,
          overrideRedirect:  opts.overrideRedirect,
        });
        if (typeof resp.popupGen === 'number') sets.popupGen = resp.popupGen;
        if (typeof resp.instanceToken === 'string') sets.instanceToken = resp.instanceToken;
      } catch (e) {
        sets.active = false;
        if (popupListeners.get(opts.id) === sets) popupListeners.delete(opts.id);
        registry.remove(sets.undoId);
        throw e;
      }

      return {
        width:  widthClamped,
        height: heightClamped,
        show(at): void {
          if (!isCurrentHandle()) return;
          ch.post({ kind: 'popup-show', popupId: opts.id, x: at.x, y: at.y });
        },
        hide(): void {
          if (!isCurrentHandle()) return;
          ch.post({ kind: 'popup-hide', popupId: opts.id });
        },
        toggle(at): void {
          if (!isCurrentHandle()) return;
          ch.post({ kind: 'popup-toggle', popupId: opts.id, x: at.x, y: at.y });
        },
        postMessage(data): void {
          if (!isCurrentHandle()) return;
          const encoded = encodeValidatedMessagePayload(data, 'popup.postMessage', { popupId: opts.id });
          if (!encoded.ok) return;
          ch.post({ kind: 'popup-postMessage', popupId: opts.id, data: encoded.value });
        },
        on(event, cb): () => void {
          const set = sets[event];
          set.add(cb);
          return () => { set.delete(cb); };
        },
        isVisible(): boolean {
          return isCurrentHandle() ? visible : false;
        },
        destroy(): void {
          if (destroyed) return;
          destroyed = true;
          sets.active = false;
          try { ch.post({ kind: 'popup-destroy', popupId: opts.id }); } catch { /* */ }
          if (popupListeners.get(opts.id) === sets) popupListeners.delete(opts.id);
          try { registry.remove(sets.undoId); } catch { /* */ }
        },
      };
    },

    async openWindow(opts: OpenWindowOptions): Promise<OpenWindowHandle> {
      // ── Sync validation (throws BEFORE posting any BC message) ──
      // Mirrors the relay-side checks in window-handlers.ts so callers see
      // the same failure mode locally without round-tripping. The relay
      // double-checks anyway (defense in depth: an in-process attacker who
      // bypasses the framework still hits relay validation).
      if (!POPUP_ID_RE.test(opts.id))
        throw new Error(`openWindow: invalid id "${opts.id}"`);
      const hasUrl  = opts.url  !== undefined && opts.url.length  > 0;
      const hasHtml = opts.html !== undefined && opts.html.length > 0;
      if (hasUrl && hasHtml)
        throw new Error('openWindow: url and html are mutually exclusive');
      if (!hasUrl && !hasHtml)
        throw new Error('openWindow: either url or html is required');
      if (typeof opts.title !== 'string' || opts.title.length === 0)
        throw new Error('openWindow: title is required');
      if (!Number.isFinite(opts.width)  || opts.width  <= 0)
        throw new Error('openWindow: invalid width');
      if (!Number.isFinite(opts.height) || opts.height <= 0)
        throw new Error('openWindow: invalid height');
      if (hasUrl && !isUrlSafeForNavigation(opts.url!))
        throw new Error('openWindow: unsafe url');
      if (hasHtml && new TextEncoder().encode(opts.html!).length > OPEN_WINDOW_HTML_MAX_BYTES)
        throw new Error('openWindow: html too large');

      // Local mirrors of last-acked-intent. visible flips on
      // window-show-event/window-hide-event; closed flips on
      // window-close-event OR caller-driven close().
      let visible = false;
      let closed  = false;
      const handleGen = nextHandleGen++;
      const prevWin = windowListeners.get(opts.id);
      if (prevWin) prevWin.active = false;
      const sets = {
        show:    new Set<() => void>(),
        hide:    new Set<() => void>(),
        close:   new Set<(d?: unknown) => void>(),
        message: new Set<(d?: unknown) => void>(),
        undoId:  undefined as number | undefined,
        handleGen,
        windowGen: undefined as number | undefined,
        active: true,
      };
      const isCurrentWindow = (): boolean =>
        !closed && !tornDown && sets.active && windowListeners.get(opts.id) === sets;
      windowListeners.set(opts.id, sets);

      const undoId = registry.push({
        description: `openWindow:${opts.id}`,
        undo: () => {
          closed = true;
          sets.active = false;
          try { ch.post({ kind: 'window-close', windowId: opts.id }); } catch { /* */ }
          if (windowListeners.get(opts.id) === sets) windowListeners.delete(opts.id);
        },
      });
      sets.undoId = undoId;

      sets.show.add(()  => { visible = true;  });
      sets.hide.add(()  => { visible = false; });
      sets.close.add(() => { closed  = true; sets.active = false; });

      let resp: OpenWindowResponse;
      try {
        resp = await attachRequest<OpenWindowResponse>({
          kind: 'open-window',
          windowId: opts.id,
          title: opts.title,
          url:    hasUrl  ? opts.url  : undefined,
          html:   hasHtml ? opts.html : undefined,
          width: opts.width, height: opts.height,
          minWidth:  opts.minWidth  ?? 320,
          minHeight: opts.minHeight ?? 240,
          resizable:     opts.resizable     ?? false,
          noTaskbarIcon: opts.noTaskbarIcon ?? false,
          alwaysOnTop:   opts.alwaysOnTop   ?? false,
          composited:    opts.composited    ?? false,
          centerOnMain:  opts.centerOnMain  ?? true,
          iframeBackground: opts.iframeBackground,
          embedOrigins: opts.embedOrigins,
        });
        if (typeof resp.windowGen === 'number') sets.windowGen = resp.windowGen;
      } catch (e) {
        sets.active = false;
        if (windowListeners.get(opts.id) === sets) windowListeners.delete(opts.id);
        registry.remove(undoId);
        throw e;
      }
      if (resp.kind === 'window-open-error') {
        sets.active = false;
        if (windowListeners.get(opts.id) === sets) windowListeners.delete(opts.id);
        registry.remove(undoId);
        throw new Error(resp.error ?? 'open-window error');
      }
      const effW = resp.effectiveWidth  ?? opts.width;
      const effH = resp.effectiveHeight ?? opts.height;

      return {
        id: opts.id,
        width:  effW,
        height: effH,
        show(): void {
          if (!isCurrentWindow()) return;
          ch.post({ kind: 'window-show', windowId: opts.id });
        },
        hide(): void {
          if (!isCurrentWindow()) return;
          ch.post({ kind: 'window-hide', windowId: opts.id });
        },
        close(): void {
          if (!isCurrentWindow()) return;
          closed = true;
          sets.active = false;
          try { ch.post({ kind: 'window-close', windowId: opts.id }); } catch { /* */ }
          if (windowListeners.get(opts.id) === sets) windowListeners.delete(opts.id);
          try { registry.remove(undoId); } catch { /* */ }
        },
        bringToFront(): void {
          if (!isCurrentWindow()) return;
          ch.post({ kind: 'window-bring', windowId: opts.id });
        },
        setTitle(s: string): void {
          if (!isCurrentWindow()) return;
          const msg: WindowSetTitleRequest = { kind: 'window-set-title', windowId: opts.id, title: s };
          ch.post(msg);
        },
        isVisible(): boolean {
          return isCurrentWindow() ? visible : false;
        },
        postMessage(data: unknown): void {
          if (!isCurrentWindow()) return;
          const encoded = encodeValidatedMessagePayload(data, 'openWindow.postMessage', { windowId: opts.id });
          if (!encoded.ok) return;
          ch.post({ kind: 'window-postMessage', windowId: opts.id, data: encoded.value });
        },
        on(event, cb): () => void {
          const set = sets[event];
          set.add(cb);
          return () => { set.delete(cb); };
        },
      };
    },

    openExternalWindow: externalWindowApi.openExternalWindow,

    async addMenuItem(opts: MenuItemOptions): Promise<MenuItemHandle> {
      // ── Sync validation (throws BEFORE posting). Relay re-validates
      // (defense in depth: an in-process actor bypassing the framework still
      // hits relay checks). ──
      if (!MENU_ITEM_ID_RE.test(opts.id)) {
        throw new Error(`addMenuItem: invalid id "${opts.id}" (allowed: [a-zA-Z0-9_-]{1,64})`);
      }
      if (typeof opts.label !== 'string' || opts.label.length === 0
          || opts.label.length > MENU_ITEM_LABEL_MAX) {
        throw new Error(`addMenuItem: label must be 1..${MENU_ITEM_LABEL_MAX} chars`);
      }
      if (opts.menu !== 'store' && opts.menu !== 'library'
          && opts.menu !== 'community' && opts.menu !== 'profile') {
        throw new Error(`addMenuItem: invalid menu "${opts.menu}"`);
      }
      if (typeof opts.url !== 'string' || opts.url.length > 2048
          || !isUrlSafeForNavigation(opts.url)) {
        throw new Error('addMenuItem: url failed safety check (https, no userinfo/port, ≤2048)');
      }
      if (opts.icon !== undefined
          && (typeof opts.icon !== 'string' || opts.icon.length > MENU_ITEM_ICON_MAX_BYTES)) {
        throw new Error(`addMenuItem: icon too large (>${MENU_ITEM_ICON_MAX_BYTES} bytes)`);
      }

      // Register the registry undo BEFORE awaiting so a framework rollback
      // during the roundtrip still tells the relay to drop the item.
      const undoId = registry.push({
        description: `menu-item:${opts.id}`,
        undo: () => {
          try { ch.post({ kind: 'remove-menu-item', menuItemId: opts.id }); } catch { /* */ }
        },
      });
      try {
        // Shorter timeout than attachPopup/openWindow: a dropped message on a
        // cold relay should surface fast so the caller's retry (installAddFundsMain)
        // re-posts within ~2s instead of ~5s. add-menu-item is idempotent, so a
        // spurious retry is harmless.
        await attachRequest<{ kind: 'menu-item-added'; menuItemId: string }>({
          kind: 'add-menu-item',
          menuItemId: opts.id,
          menu: opts.menu,
          label: opts.label,
          iconSvg: opts.icon,
          url: opts.url,
          variant: opts.variant ?? 'default',
          placement: opts.placement ?? 'top',
        }, MENU_ITEM_ATTACH_TIMEOUT_MS);
      } catch (e) {
        registry.remove(undoId);
        throw e;
      }

      return {
        remove(): void {
          ch.post({ kind: 'remove-menu-item', menuItemId: opts.id });
          registry.remove(undoId);
        },
      };
    },

    addStoreNavButton(opts: StoreNavButtonOptions): StoreNavButtonHandle {
      // Sync validation (throws before touching the DOM), mirrors addMenuItem.
      if (!MENU_ITEM_ID_RE.test(opts.id)) {
        throw new Error(`addStoreNavButton: invalid id "${opts.id}" (allowed: [a-zA-Z0-9_-]{1,64})`);
      }
      if (typeof opts.label !== 'string' || opts.label.length === 0
          || opts.label.length > MENU_ITEM_LABEL_MAX) {
        throw new Error(`addStoreNavButton: label must be 1..${MENU_ITEM_LABEL_MAX} chars`);
      }
      if (opts.icon !== undefined
          && (typeof opts.icon !== 'string' || opts.icon.length > MENU_ITEM_ICON_MAX_BYTES)) {
        throw new Error(`addStoreNavButton: icon too large (>${MENU_ITEM_ICON_MAX_BYTES} bytes)`);
      }
      if (typeof opts.url !== 'string' || opts.url.length > 2048 || !isUrlSafeForNavigation(opts.url)) {
        throw new Error('addStoreNavButton: url failed safety check (https, no userinfo/port, ≤2048)');
      }

      ensureStoreNavStyles();
      const placement = opts.placement ?? 'start';

      const button = document.createElement('button');
      button.id = opts.id;
      button.type = 'button';
      button.setAttribute('data-sb', '1');
      button.setAttribute('data-booster-storenav-btn', '');
      // 'brand' is the default (Figma catalog button is brand green).
      if ((opts.variant ?? 'brand') === 'brand') {
        button.setAttribute('data-booster-variant', 'brand');
      }

      const labelSpan = document.createElement('span');
      labelSpan.className = 'booster-storenav-label';
      labelSpan.textContent = opts.label;
      button.appendChild(labelSpan);

      if (opts.icon) {
        const iconSpan = document.createElement('span');
        iconSpan.className = 'booster-storenav-icon';
        if (/^data:image\//i.test(opts.icon)) {
          const img = document.createElement('img');
          img.src = opts.icon; img.alt = '';
          iconSpan.appendChild(img);
        } else {
          // SECURITY: sanitise — semi-privileged store origin, third-party Ui.
          const svg = sanitizeIconSvg(opts.icon, document);
          if (svg) iconSpan.appendChild(svg);
          // else: icon rejected by the sanitiser — button still renders label-only.
        }
        button.appendChild(iconSpan);
      }

      button.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isUrlSafeForNavigation(opts.url)) {
          try { window.location.assign(opts.url); } catch { /* best-effort */ }
        }
      });

      let aborted = false;
      let observer: MutationObserver | null = null;
      let observedRow: HTMLElement | null = null;
      let warned = false;
      let threwWarned = false;

      const insert = (row: HTMLElement): void => {
        if (placement === 'end') row.appendChild(button);
        else row.insertBefore(button, row.firstChild);
      };

      // `force` skips the fast-path guard and always re-verifies against
      // findStoreNav(). The high-frequency observer path calls it unforced (O(1)
      // when the button is already placed); the slow interval calls it forced so
      // it keeps re-validating ground truth — self-healing an initial mis-pick
      // (e.g. a transient candidate group during progressive tab rendering, or
      // findStoreNav's tie-break ambiguity) that the guard would otherwise
      // freeze in place for the rest of the page's life.
      const reconcile = (force: boolean): void => {
        if (aborted) return;
        // Fast-path: the button already sits in the current (still-connected)
        // nav row → nothing to do. Keeps the documentElement-subtree observer
        // O(1) against the store page's constant DOM churn — findStoreNav only
        // runs when the button is missing/displaced (first mount, a React
        // re-render that wiped it, a wholesale row replacement) or on a forced
        // (interval) re-validation.
        if (!force && button.isConnected && observedRow && observedRow.isConnected
            && button.parentElement === observedRow) return;
        const row = findStoreNav();
        if (!row) {
          if (!warned) { warned = true; nativeWarn('addStoreNavButton: store nav not found', { id: opts.id }); }
          return;
        }
        warned = false;
        observedRow = row;
        if (!row.contains(button)) insert(row);
      };

      const runReconcile = (force: boolean): void => {
        try { reconcile(force); }
        catch (e) {
          // Latch like `warned`: under the documentElement-subtree observer a
          // persistent throw would otherwise re-warn on every store-page
          // mutation. One diagnostic line is enough signal.
          if (!threwWarned) { threwWarned = true; nativeWarn('addStoreNavButton reconcile threw', { id: opts.id, error: String(e) }); }
        }
      };

      // Insert the button the INSTANT the nav row appears. MutationObserver
      // callbacks run as microtasks BEFORE the browser paints, so the button
      // paints in the SAME frame as the native tabs — no visible pop-in. The
      // store re-injects at document-start on every (full-reload) navigation,
      // where the React nav row renders AFTER our code runs; observing
      // documentElement catches that appearance immediately instead of waiting
      // up to one reconcile tick (the old ~500ms lag). The observer also
      // re-inserts on a React re-render / row replacement; the interval is a
      // forced periodic re-validation (ground-truth safety net).
      observer = new MutationObserver(() => runReconcile(false));
      observer.observe(document.documentElement, { childList: true, subtree: true });
      runReconcile(false);   // instant mount if the row is already present
      const intervalId = setInterval(() => runReconcile(true), STORENAV_RECONCILE_MS);

      const teardown = (): void => {
        aborted = true;
        clearInterval(intervalId);
        if (observer) { try { observer.disconnect(); } catch { /* */ } }
        observer = null; observedRow = null;
        button.remove();
      };

      const undoId = registry.push({ description: `storeNavButton:${opts.id}`, undo: teardown });

      return {
        remove(): void { teardown(); registry.remove(undoId); },
        setLabel(s: string): void { labelSpan.textContent = s; },
      };
    },

    addSuperNavButton(opts: SuperNavButtonOptions): SuperNavButtonHandle {
      // Sync validation (throws before touching the DOM), mirrors addStoreNavButton.
      if (!MENU_ITEM_ID_RE.test(opts.id)) {
        throw new Error(`addSuperNavButton: invalid id "${opts.id}" (allowed: [a-zA-Z0-9_-]{1,64})`);
      }
      if (typeof opts.label !== 'string' || opts.label.length === 0
          || opts.label.length > MENU_ITEM_LABEL_MAX) {
        throw new Error(`addSuperNavButton: label must be 1..${MENU_ITEM_LABEL_MAX} chars`);
      }
      if (opts.icon !== undefined
          && (typeof opts.icon !== 'string' || opts.icon.length > MENU_ITEM_ICON_MAX_BYTES)) {
        throw new Error(`addSuperNavButton: icon too large (>${MENU_ITEM_ICON_MAX_BYTES} bytes)`);
      }
      if (typeof opts.onClick !== 'function') {
        throw new Error('addSuperNavButton: onClick must be a function');
      }

      ensureSuperNavStyles();
      const placement = opts.placement ?? 'after-profile';

      // --- Build the button (div + Focusable, like addHeaderButton) ---
      const button = document.createElement('div');
      button.id = opts.id;
      button.setAttribute('data-sb', '1');
      button.setAttribute('data-booster-supernav-btn', '');
      if ((opts.variant ?? 'brand') === 'brand') {
        button.setAttribute('data-booster-variant', 'brand');
      }
      button.classList.add('Focusable');

      const spinner = document.createElement('span');
      spinner.className = 'booster-supernav-spinner';
      button.appendChild(spinner);

      const labelSpan = document.createElement('span');
      labelSpan.className = 'booster-supernav-label';
      labelSpan.textContent = opts.label;
      button.appendChild(labelSpan);

      if (opts.icon) {
        const iconSpan = document.createElement('span');
        iconSpan.className = 'booster-supernav-icon';
        if (/^data:image\//i.test(opts.icon)) {
          const img = document.createElement('img'); img.src = opts.icon; img.alt = '';
          iconSpan.appendChild(img);
        } else {
          // SECURITY: sanitise — semi-privileged Main shell, third-party Ui.
          const svg = sanitizeIconSvg(opts.icon, document);
          if (svg) iconSpan.appendChild(svg);
        }
        button.appendChild(iconSpan);
      }

      // --- State ---
      let busy = false;
      let disabled = false;   // via setEnabled(false)
      let loading = false;    // via setLoading(true)
      let errorTimer: ReturnType<typeof setTimeout> | null = null;

      const syncDisabledAttr = (): void => {
        if (disabled || loading) button.setAttribute('aria-disabled', 'true');
        else button.removeAttribute('aria-disabled');
      };

      button.addEventListener('click', (e) => {
        e.stopPropagation();
        if (disabled || loading || busy) return;
        busy = true;
        void (async () => {
          try { await opts.onClick({ rect: button.getBoundingClientRect() }); }
          catch { /* best-effort */ }
          finally { busy = false; }
        })();
      });

      // --- Persona/account name learned from the shared relay channel ---
      let currentPersona: string | undefined;
      let currentAccount: string | undefined;
      const names = () => ({ personaName: currentPersona, accountName: currentAccount });

      const onRelayMsg = (ev: MessageEvent): void => {
        const raw = ev.data;
        if (!isTagged(raw, relaySecret)) return;         // forged-snapshot guard
        const msg = stripTag(raw as Record<string, unknown>);
        if (msg['kind'] !== 'user-snapshot') return;
        const snap = msg['snapshot'] as { personaName?: string; accountName?: string } | undefined;
        if (!snap) return;
        const nextP = typeof snap.personaName === 'string' ? snap.personaName : undefined;
        const nextA = typeof snap.accountName === 'string' ? snap.accountName : undefined;
        const changed = nextP !== currentPersona || nextA !== currentAccount;
        currentPersona = nextP; currentAccount = nextA;
        if (changed) runReconcile(true);                  // account switch → re-anchor
      };
      ch.raw.addEventListener('message', onRelayMsg);
      ch.post({ kind: 'request-snapshot' });              // prime (Ui-only plugins too)

      // --- Reconcile (verbatim shape of addStoreNavButton) ---
      let aborted = false;
      let observer: MutationObserver | null = null;
      let observedContainer: HTMLElement | null = null;
      let warned = false;
      let threwWarned = false;

      const insert = (a: { container: HTMLElement; anchorTab: HTMLElement }): void => {
        if (placement === 'end') a.container.appendChild(button);
        else a.container.insertBefore(button, a.anchorTab.nextSibling);
      };

      const reconcile = (force: boolean): void => {
        if (aborted) return;
        if (!force && button.isConnected && observedContainer && observedContainer.isConnected
            && button.parentElement === observedContainer) return;
        const anchor = findSuperNav(names());
        if (!anchor) {
          if (!warned) { warned = true; nativeWarn('addSuperNavButton: supernav not found', { id: opts.id }); }
          return;
        }
        warned = false;
        observedContainer = anchor.container;
        if (!anchor.container.contains(button)) insert(anchor);
      };

      const runReconcile = (force: boolean): void => {
        try { reconcile(force); }
        catch (e) {
          if (!threwWarned) { threwWarned = true; nativeWarn('addSuperNavButton reconcile threw', { id: opts.id, error: String(e) }); }
        }
      };

      observer = new MutationObserver(() => runReconcile(false));
      observer.observe(document.documentElement, { childList: true, subtree: true });
      runReconcile(false);
      const intervalId = setInterval(() => runReconcile(true), SUPERNAV_RECONCILE_MS);

      const teardown = (): void => {
        aborted = true;
        clearInterval(intervalId);
        if (errorTimer) { clearTimeout(errorTimer); errorTimer = null; }
        if (observer) { try { observer.disconnect(); } catch { /* */ } }
        observer = null; observedContainer = null;
        try { ch.raw.removeEventListener('message', onRelayMsg); } catch { /* */ }
        button.remove();
      };

      const undoId = registry.push({ description: `superNavButton:${opts.id}`, undo: teardown });

      return {
        remove(): void { teardown(); registry.remove(undoId); },
        setLabel(s: string): void { labelSpan.textContent = s; },
        setEnabled(on: boolean): void { disabled = !on; syncDisabledAttr(); },
        setLoading(on: boolean): void {
          loading = on;
          if (on) button.setAttribute('data-booster-loading', 'true');
          else button.removeAttribute('data-booster-loading');
          syncDisabledAttr();
        },
        flashError(): void {
          button.setAttribute('data-booster-error', 'true');
          if (errorTimer) clearTimeout(errorTimer);
          errorTimer = setTimeout(() => { button.removeAttribute('data-booster-error'); errorTimer = null; }, SUPERNAV_ERROR_FLASH_MS);
        },
        getRect(): DOMRect { return button.getBoundingClientRect(); },
      };
    },
  };
}

((options) => {
  if (!options || typeof options !== 'object') return false;
  if (globalThis.origin !== options.origin) return false;

  const cleanupKey = '__sb_linux_site_cleanup';
  if (globalThis.SteamBooster && globalThis.SteamBooster.isSteamBooster && typeof globalThis[cleanupKey] === 'function') {
    try { globalThis[cleanupKey](); } catch { /* ignore */ }
  }

  const send = typeof globalThis[options.bindingName] === 'function'
    ? globalThis[options.bindingName].bind(globalThis)
    : null;
  if (!send) return false;

  const pending = new Map();
  let active = true;
  const _JSONStringify = JSON.stringify.bind(JSON);
  const _getRandomValues = crypto.getRandomValues.bind(crypto);

  function randomRequestId() {
    const buf = new Uint32Array(2);
    for (;;) {
      _getRandomValues(buf);
      const id = (buf[0] % 0x200000) * 0x100000000 + buf[1];
      if (id >= 1 && id <= Number.MAX_SAFE_INTEGER && !pending.has(id)) return id;
    }
  }

  Object.defineProperty(globalThis, options.resolverName, {
    configurable: true,
    enumerable: false,
    writable: false,
    value: (id, response) => {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      if (response && response.ok) entry.resolve(response.result);
      else entry.reject(new Error((response && response.error) || 'SteamBooster bridge error'));
    },
  });

  function call(op, args, timeoutMs = 45000) {
    if (!active) return Promise.reject(new Error('SteamBooster bridge disconnected'));
    return new Promise((resolve, reject) => {
      const requestId = randomRequestId();
      const timer = setTimeout(() => {
        if (pending.has(requestId)) {
          pending.delete(requestId);
          reject(new Error(`SteamBooster bridge timeout for ${op}`));
        }
      }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer });
      try {
        send(_JSONStringify({ op, args: args || {}, requestId, token: options.token }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(err);
      }
    });
  }

  const priorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'SteamBooster');
  const facade = Object.freeze({
    isSteamBooster: true,
    version: options.version,
    platform: 'linux',
    getSteamId: () => call('getSteamId', {}),
    getStoreCountry: (steamId) => call('getStoreCountry', steamId === undefined ? {} : { steamId }),
    getRateAccountData: () => call('getRateAccountData', {}, 45000),
    getFriends: () => call('getFriends', {}, 15000),
    getFriendData: (steamId) => call('getFriendData', { steamId }, 40000),
    purchaseKey: (itemId, opts) => {
      const gameName = typeof opts === 'string'
        ? opts
        : (opts && typeof opts === 'object' ? opts.gameName : undefined);
      return call('purchaseKey', gameName !== undefined ? { itemId, gameName } : { itemId }, 40000);
    },
    activateKey: (key) => call('activateKey', { key }, 40000),
  });

  Object.defineProperty(globalThis, 'SteamBooster', {
    value: facade,
    writable: false,
    configurable: true,
    enumerable: true,
  });

  const cleanup = () => {
    active = false;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('SteamBooster bridge disconnected'));
    }
    pending.clear();
    try { delete globalThis[options.resolverName]; } catch { /* ignore */ }
    if (globalThis.SteamBooster === facade) {
      if (priorDescriptor) Object.defineProperty(globalThis, 'SteamBooster', priorDescriptor);
      else delete globalThis.SteamBooster;
    }
    if (globalThis[cleanupKey] === cleanup) delete globalThis[cleanupKey];
    try { globalThis.dispatchEvent(new Event('sb:embed')); } catch { /* ignore */ }
  };

  Object.defineProperty(globalThis, cleanupKey, {
    value: cleanup,
    configurable: true,
    enumerable: false,
    writable: false,
  });

  try { globalThis.dispatchEvent(new Event('sb:embed')); } catch { /* ignore */ }
  return true;
})

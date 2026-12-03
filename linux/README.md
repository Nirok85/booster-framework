# SteamBooster Linux Native Injector & Host

Нативный Linux-порт хоста/инжектора **SteamBooster** (в оригинале на Windows поставлявшегося как закрытый C++/WinRT бинарник), написанный на TypeScript/Bun для работы напрямую через Chrome DevTools Protocol (`127.0.0.1:<port>`) со Steam Client for Linux.

## Что реализовано

- **CDP-инжектор (`src/injector.ts`, `src/cdp-client.ts`)**:
  - Автоматическое определение запущенного `steam` / `steamwebhelper` через `/proc`, проверка владельца слушающего CDP-сокета (`/proc/net/tcp{,6}` + `/proc/<pid>/fd` + UID + проверка пути бинарника Steam и `/json/version`), валидация каждого `webSocketDebuggerUrl` (`127.0.0.1:<port>/devtools/...`), выбор случайного свободного порта при `--launch` или явный `--devtools-port=<port>`.
  - Строгий origin-gate (`targets.ts` + runtime origin-guard в начале бандла + авто-отцепление `web`/`site`-таргета при навигации на сторонний origin).
  - Классификация и инъекция в 5 типов контекстов: `shared` (`SharedJSContext`), `tabbedBrowser` (`TabbedPopupBrowser`), `main` (главное окно Steam), `web` (`store/steamcommunity/help/checkout.steampowered.com` с `Page.addScriptToEvaluateOnNewDocument`), `site` (внешняя страница SteamBalance через `resources/site_bridge.js`).
  - Порядок запуска строго соблюдается: `SharedJSContext` инжектируется первым, чтобы `BroadcastChannel` / `PopupManager`-relay был готов до подключения `Main`/`Web`.
- **Host Bridge & Capabilities (`src/bridge-ops.ts`, `src/secrets.ts`, `src/crypto-store.ts`)**:
  - Одноразовые per-launch секреты и per-plugin токены с constant-time проверкой (`timingSafeEqual` по SHA-256 дайджестам).
  - Шифрованное локальное хранилище плагинов (`AES-256-GCM` с AAD `${pluginId}/${name}`, персистентным 32-байтовым ключом в `~/.local/share/steambooster-linux/configs/.master.key` с проверкой `lstat` / `0600` / UID, проверкой членства плагина в активном манифесте, лимитом 256 KB на чтение и 4 MB на плагин).
  - Потоково-ограниченный `net_fetch` (до 2 MB с `Content-Length` + streaming reader limit, только `https://`, проверка `allowedHosts`, `redirect: 'manual'`, фильтрация заголовков).
  - Поддержка подписанных v2-манифестов (`--manifest-url` **обязательно** требует `--manifest-pubkey` в режиме fail-closed; проверка Ed25519, semver, CDN-allowlist и CSS-селекторов `tabbedShellHints`; `--dev-plugin` заблокирован при `SB_PRODUCTION=1`).
  - Аутентифицированная и rate-limited шина `log` с санитайзингом от log forging (`CR/LF`) и эвристической редакцией секретов/PII.

## Модель угроз и приватность (Site Bridge & PII)

- **Trust model единого JS-мира**: все плагины одного `ContextKind` исполняются в общем JS-окружении CEF-таргета; `capabilities` / per-plugin boot tokens не образуют внутрибраузерную песочницу между ко-резидентными плагинами и предназначены для авторизации запросов в нативном хосте (`BridgeRouter`), разделения конфигурации (`AES-256-GCM` AAD), проверки контекста/URL и явного аудита разрешений подписанного манифеста. Межконтекстный relay (`SharedJSContext`) и нативный хост (`BridgeRouter` / `SiteHost`) отделены криптографическими секретами запуска, `MessageChannel` (для `popup` <-> `relay`) и проверкой CDP `executionContextId`.
- **Site Bridge (`resources/site_bridge.js`, `src/site-host.ts`)**: страница на настроенном `https://`-origin (`frontOrigin`, по умолчанию `https://steambalance.cc`) получает ограниченный набор методов (`getSteamId`, `getStoreCountry`, `getRateAccountData`, `getFriends`, `getFriendData`, `purchaseKey`, `activateKey`) под защитой per-launch `siteToken` и нативного rate-limiting'а. Безопасность этих операций предполагает корректный CSP / отсутствие XSS на самом сайте `frontOrigin`.
- **Приватность**: Steam `accountName` не записывается в `steambooster.log`; `setup_id` хранится в `~/.local/share/steambooster-linux/setup_id` (`0600`) для технической диагностики; чувствительные поля (токены, JWT, email, SteamID) редактируются в логах.
- **CEF-триггер (`.cef-enable-remote-debugging`)**: включайте только при осознанной необходимости, так как он открывает localhost CDP-порт при каждом запуске Steam; предпочтительнее использовать `--launch` / `--restart-steam` с динамическим портом. `./install.sh --uninstall` удаляет триггер автоматически.
- **TabbedBrowser & заголовки окон (`resources/tabbed_shell_controller.js.in`, `src/x11-title.ts`)**:
  - Скрытие стандартной верхней панели навигации для вкладок SteamBalance (`hideTopChrome`), управление кнопкой `close` и заголовком вкладки.
  - Обновление нативных заголовков окон через CDP + X11 `xdotool`/`xprop` (включая XWayland на Wayland).
- **Tray GUI & Desktop Entry (`desktop/steambooster_tray.py`, `install.sh`)**:
  - Системный трей на PyQt5 (опционально) с просмотром логов в реальном времени, проверкой статуса CDP, переключателем `.cef-enable-remote-debugging` и кнопкой запуска диагностики.

## Требования

- [Bun](https://bun.sh) `>= 1.3.0` (для сборки из исходников; собранный бинарник `out/steambooster-linux` автономен).
- Steam for Linux (нативный или Flatpak `com.valvesoftware.Steam`).
- Опционально: `xdotool` и `xprop` (для переименования заголовка X11-окна), `python3-pyqt5` (для трей-приложения).

## Быстрый старт из исходников

```bash
# 1. Собрать booster-framework и booster-plugins
cd ../booster-framework
bun install && bun run scripts/gen-strings.ts && bun run build

cd ../../booster-plugins
bun install && bun run gen-strings && bun run build

# 2. Проверить окружение Linux
cd ../booster-framework/linux
bun run doctor

# 3. Запустить с автоматическим стартом Steam (если ещё не запущен)
bun run start -- --launch --restart-steam
```

### Полезные флаги CLI

- `--launch` — запустить Steam с `-cef-enable-debugging -devtools-port=8080`, если клиент не запущен.
- `--restart-steam` — перезапустить Steam, если он уже запущен без флага отладки CEF.
- `--enable-cef-file` / `--disable-cef-file` — создать или удалить `~/.local/share/Steam/.cef-enable-remote-debugging` (постоянный режим отладки CEF при любом запуске Steam).
- `--watch` — отслеживать изменения `booster-framework.js` / плагинов и выполнять live rollback + hot-reload.
- `--dev-plugin=<path>` — подключить локальный плагин (`.js` с соседним `.meta.json`).
- `--doctor` — диагностика путей Steam, наличия CDP-порта, утилит X11 и собранных бандлов.

## Установка в систему (user-level XDG)

```bash
./install.sh
```

Скрипт соберёт `booster-framework`, соседний `booster-plugins` (если присутствует), скомпилирует standalone-бинарник `~/.local/bin/steambooster-linux`, установит ресурс/бандлы в `~/.local/share/steambooster-linux/` и создаст ярлык в меню приложений (`~/.local/share/applications/steambooster.desktop`).

Для удаления:

```bash
./install.sh --uninstall
```

## Тесты

```bash
bun run typecheck
bun test tests/
```

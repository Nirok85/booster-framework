# SteamBooster Linux Native Injector & Host

Нативный Linux-порт хоста/инжектора **SteamBooster** (в оригинале на Windows поставлявшегося как закрытый C++/WinRT бинарник), написанный на TypeScript/Bun для работы напрямую через Chrome DevTools Protocol (`127.0.0.1:<port>`) со Steam Client for Linux.

## Что реализовано

- **CDP-инжектор (`src/injector.ts`, `src/cdp-client.ts`)**:
  - Автоматическое определение запущенного `steam` / `steamwebhelper` через `/proc` и порта DevTools (`-devtools-port` / `--remote-debugging-port`, по умолчанию `8080`), запуск или перезапуск Steam с флагами `-cef-enable-debugging -devtools-port=8080`, либо управление файлом `~/.local/share/Steam/.cef-enable-remote-debugging` (в том числе для Flatpak `com.valvesoftware.Steam`).
  - Классификация и инъекция в 5 типов контекстов: `shared` (`SharedJSContext`), `tabbedBrowser` (`TabbedPopupBrowser`), `main` (главное окно Steam), `web` (`store/steamcommunity/help/checkout.steampowered.com` с `Page.addScriptToEvaluateOnNewDocument`), `site` (внешняя страница SteamBalance через `resources/site_bridge.js`).
  - Порядок запуска строго соблюдается: `SharedJSContext` инжектируется первым, чтобы `BroadcastChannel` / `PopupManager`-relay был готов до подключения `Main`/`Web`.
- **Host Bridge & Capabilities (`src/bridge-ops.ts`, `src/secrets.ts`, `src/crypto-store.ts`)**:
  - Генерация одноразовых per-launch секретов и per-plugin токенов (`_sec`, `__SB_PLUGIN_BOOT__`).
  - Шифрованное локальное хранилище плагинов (`AES-256-GCM` с AAD `${pluginId}/${name}`, ключом в `~/.local/share/steambooster-linux/configs/.master.key`, лимитом 256 KB на чтение и 4 MB на плагин).
  - Проксирование `net_fetch` с проверкой `allowedHosts`, `https://`, `redirect: 'manual'`, фильтрацией системных заголовков и добавлением заголовков `x-booster*`.
  - Шина событий `bus.publish` с проверкой префикса топика, кэш регионов Steam `store_countries.json`, редактирование чувствительных полей в ротируемых логах (`~/.local/share/steambooster-linux/logs/steambooster.log`).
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

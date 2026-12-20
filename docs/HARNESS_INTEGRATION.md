# Интеграция Agent Desk в популярные и кастомные харнесы

Agent Desk построен по принципу **один локальный демон (`127.0.0.1:47821`) + тонкий MCP stdio-адаптер + встраиваемый Web/MCP App UI**. Поэтому его можно подключить как к готовым IDE/CLI-агентам, так и глубоко встроить в собственный харнес (например, **KB Labs Agents / Studio**, Electron-приложение или веб-чат).

---

## 1. Популярные харнесы: сравнение, плюсы/минусы и конфиги

### Сравнение возможностей

| Харнес | Как подключается | Inline-карточка в чате | Боковая панель (Observer) | Auto-resume (`Done — continue`) | Параллельные браузеры без фокуса | Desktop (macOS фон) | Dev Keychain Auth |
| --- | --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Codex (встроенный Computer Use)** | Нативно в приложении | ✅ Нативно | ✅ Нативно | ✅ Нативно | ⚠️ Ограниченно | ✅ Нативно | ❌ Ручной ввод |
| **Antigravity + Agent Desk** | MCP App plugin (`ui://desk/*`) | ✅ `card.html` | ✅ `aux_pane` (`browserView`) | ✅ `sendMessage` | ✅ Полная изоляция | ✅ `cua-driver` | ✅ Keychain + policy |
| **Claude Desktop + Agent Desk** | MCP stdio (`claude_desktop_config.json`) | ⚠️ Зависит от поддержки MCP Apps | ⚠️ Через браузер (`agent-desk ui`) | ⚠️ Блокирующий `wait: true` | ✅ | ✅ | ✅ |
| **Claude Code + Agent Desk** | MCP stdio (`~/.claude.json`) + skill | ❌ CLI | ⚠️ Браузер / отдельное окно | ⚠️ Блокирующий `wait: true` | ✅ | ✅ | ✅ |
| **Cursor + Agent Desk** | MCP stdio (`~/.cursor/mcp.json`) + skill | ❌ | ⚠️ Вкладка / внешний браузер | ⚠️ Блокирующий `wait: true` | ✅ | ✅ | ✅ |
| **Codex CLI/App + Agent Desk** | MCP stdio (`~/.codex/config.toml`) + skill | ❌ (для внешних MCP) | ⚠️ Внешний браузер | ⚠️ Блокирующий `wait: true` | ✅ | ✅ | ✅ |
| **Gemini CLI + Agent Desk** | MCP stdio (`~/.gemini/settings.json`) + skill | ❌ CLI | ⚠️ Внешний браузер | ⚠️ Блокирующий `wait: true` | ✅ | ✅ | ✅ |
| **Windsurf + Agent Desk** | MCP stdio (`~/.codeium/windsurf/mcp_config.json`) | ❌ | ⚠️ Внешний браузер | ⚠️ Блокирующий `wait: true` | ✅ | ✅ | ✅ |
| **Свой харнес (KB Labs / Web / Electron)** | MCP/RPC + `iframe` + SSE + `postMessage` | ✅ `/card/session/:id` | ✅ `/embed/session/:id?chrome=minimal` | ✅ `handoff_completed` event | ✅ | ✅ | ✅ |

> **Главное отличие от встроенного Computer Use в Codex:**
> - **Чем хуже:** в сторонних IDE/CLI без поддержки MCP Apps нет «волшебной» нативной вклейки прямо в пузырь чата — пользователь открывает Observer через `agent-desk ui --open`. Для macOS-десктопа требуется установка `cua-driver` и выдача TCC-прав.
> - **Чем лучше:**
>   1. **Один общий демон на все харнесы** — Claude Code, Cursor, Gemini CLI и ваш собственный агент делят пул браузеров, профили кук, политики и FocusArbiter (не дергают фокус друг у друга).
>   2. **Dev Keychain Vault** — пароли локальных стендов хранятся в macOS Keychain, агент может логиниться без утечки секрета в промпт и без бесконечного «войди, пожалуйста».
>   3. **Полный контроль кода и UI** — Retina `2×`, Auto-Fit, layout audit (`overflow`, `overlaps`, `clippedTexts`, `brokenImages`), Shadow DOM / same-origin `iframe`, захват скачиваний и `postMessage`-протокол для своего продукта.

### Быстрая установка одной командой (с автоподключением харнесов)

```bash
curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash
```

Скрипт поставит Agent Desk, Chromium, проверит `cua-driver` (на macOS), покажет найденные харнесы и **предложит выбрать и подключить их** (с `.bak.<timestamp>` бэкапами, включая автоматическое создание плагина для Antigravity).

Для неинтерактивного запуска:
```bash
curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash -s -- --apply --harnesses=all
# или выборочно:
curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash -s -- --apply --harnesses=antigravity,claude-code,cursor
```

### Готовые конфиги (копируй или запусти `agent-desk setup --apply`)

> **Совет:** сначала посмотрите dry-run через `node dist/cli/index.js setup`. При `--apply` CLI автоматически создаёт `.bak.<timestamp>` копию каждого файла перед записью.

Замените `/ABSOLUTE/PATH/TO/agent-desk` на путь к вашей сборке.

#### Antigravity (максимальный UX через MCP Apps)
Устанавливается плагином `~/.gemini/config/plugins/agent-desk/` с `mcp_config.json`, `plugin.json` и симлинком `skills/agent-desk`.
- **Плюс:** полноценная компактная карточка `card.html` прямо в чате, открытие `browserView` в боковой панели и рабочее авто-продолжение (`sendMessage`).
- **Минус:** только в экосистеме Antigravity (для остальных харнесов используйте HTTP/iframe-интеграцию ниже).

#### Claude Code (`~/.claude.json`)
```json
{
  "mcpServers": {
    "agent-desk": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/agent-desk/dist/mcp/index.js"]
    }
  }
}
```
- **Плюс:** быстрая связка с кодовой базой, скилл подхватывается из `~/.claude/skills/agent-desk`.
- **Минус:** в терминале нет inline-превью — при `desk_request_handoff` используйте `wait: true` и открывайте Observer через `agent-desk ui --open`.

#### Cursor (`~/.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "agent-desk": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/agent-desk/dist/mcp/index.js"]
    }
  }
}
```
- **Плюс:** удобно дебажить фронтенд в том же редакторе, где правится код (`browser_inspect_layout`, `browser_configure` с `mobile`/`tablet`/`desktop`).
- **Минус:** нет встроенной панели Observer — откройте `agent-desk ui --open` рядом с окном IDE.

#### Codex (`~/.codex/config.toml`)
```toml
[mcp_servers.agent-desk]
command = "node"
args = ["/ABSOLUTE/PATH/TO/agent-desk/dist/mcp/index.js"]
```
- **Плюс:** добавляет к Codex изолированный пул параллельных браузеров, Keychain dev-логины и аудит адаптива, которые работают параллельно с другими агентами.
- **Минус:** дублирует встроенный Computer Use по базовым кликам; имеет смысл использовать, когда важна изоляция, профили или единая панель для нескольких агентов.

#### Gemini CLI (`~/.gemini/settings.json`)
```json
{
  "mcpServers": {
    "agent-desk": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/agent-desk/dist/mcp/index.js"]
    }
  }
}
```

#### Windsurf (`~/.codeium/windsurf/mcp_config.json`)
```json
{
  "mcpServers": {
    "agent-desk": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/agent-desk/dist/mcp/index.js"]
    }
  }
}
```

#### Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "agent-desk": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/agent-desk/dist/mcp/index.js"]
    }
  }
}
```

---

## 2. Встраивание в свой кастомный харнес (Web UI / Electron / KB Labs Agents)

### Архитектура

```text
┌───────────────────────────┐        MCP stdio / HTTP RPC        ┌──────────────────────┐
│  Backend вашего харнеса   │ ─────────────────────────────────► │  Agent Desk Daemon   │
│  (агент + оркестратор)    │ ◄───────────────────────────────── │  127.0.0.1:47821     │
└─────────────┬─────────────┘    tool results / handoff wait     │  auth-token (0600)   │
              │                                                  └──────────┬───────────┘
              │ выдаёт UI-токен / signed URL                                │
              ▼                                                             │ iframe / SSE / REST
┌───────────────────────────┐                                               │
│  Frontend вашего харнеса  │ ──────────────────────────────────────────────┘
│  (чат + side drawer)      │ ◄── postMessage: open_session / handoff_completed / pinned_element
└───────────────────────────┘
```

Готовый рабочий эталон можно открыть прямо из репозитория: [examples/custom-harness-embed.html](../examples/custom-harness-embed.html).

### 4 уровня интеграции (от простого к нативному)

#### Уровень 1 — Только MCP (5 минут)
Подключите `node dist/mcp/index.js` как обычный stdio MCP-клиент в вашем раннере агента.
- Вы получаете все `browser_*`, `desktop_*`, `desk_*` тулы.
- При необходимости ручного входа агент вызывает `desk_request_handoff(..., wait: true)`.
- Человек открывает окно через `agent-desk ui --open`.

#### Уровень 2 — Inline-карточка + Side Drawer через `iframe` (рекомендуется для старта)
В чате вашего UI рендерите компактную карточку, а по клику открывайте боковую панель с живым интерактивным экраном:

1. **Карточка в сообщении (single или multi-session список):**
   ```html
   <iframe
     src="http://127.0.0.1:47821/card/session/SESSION_ID?mode=web&token=TOKEN"
     style="width:100%;height:78px;border:0;border-radius:12px;"
   ></iframe>
   ```
   Если убрать `sessionId` (или передать `all`), список автоматически покажет все активные сеансы.

2. **Боковая панель / Drawer (минимальный хром):**
   ```html
   <iframe
     src="http://127.0.0.1:47821/embed/session/SESSION_ID?mode=web&chrome=minimal&token=TOKEN"
     style="width:100%;height:100%;border:0;"
   ></iframe>
   ```
   Параметр `chrome=minimal` скрывает лишние отступы, оставляя чистый полноразмерный Retina `2×` viewport с Auto-Fit под ширину вашего drawer.

3. **Слушайте события от Agent Desk через `postMessage`:**
   ```ts
   const ALLOWED_DESK_ORIGIN = 'http://127.0.0.1:47821';

   window.addEventListener('message', (event) => {
     if (event.origin !== ALLOWED_DESK_ORIGIN) return;
     if (event.data?.source !== 'agent-desk') return;

     const { type, payload } = event.data;

     if (type === 'open_session') {
       // payload: { sessionId, embedUrl, fullUrl }
       openSideDrawer(payload.embedUrl);
     }

     if (type === 'handoff_completed') {
       // payload: { handoffId, sessionId, outcome, url, savedProfile }
       if (payload.outcome === 'completed') {
         resumeAgentLoop(
           `Done in Agent Desk — current page: ${payload.url ?? 'active session'}. Please continue.`,
         );
       }
     }

     if (type === 'pinned_element') {
       // payload: { sessionId, selector, rect, overflowRightPx, computedStyles }
       attachContextChipToComposer(payload);
     }
   });
   ```

#### Уровень 3 — Полностью нативный `<canvas>` UI через встроенный TypeScript SDK (рекомендуется для KB Labs Agents + Studio)
Если хочется отказаться и от MCP, и от `iframe` и рисовать всё на своём UI Kit с минимальной задержкой (бинарные JPEG-кадры + `ETag`/`304` + `createImageBitmap`, на **~33% меньше трафика** без base64 JSON):

1. **В backend-агентах (`agent-desk/client`):**
   ```ts
   import { AgentDeskClient } from 'agent-desk/client';

   const desk = new AgentDeskClient(); // автозапуск и авто-апгрейд общего демона
   const { session } = await desk.startBrowser({ url: 'http://localhost:3000', label: 'KB Stand' });
   const snap = await desk.snapshot(session.id, { includeImage: false });
   const frame = await desk.fetchFrameBytes(session.id); // raw Uint8Array JPEG + ETag
   ```
2. **В backend-плагине Studio (`agent-desk/proxy`):**
   ```ts
   import { createAgentDeskProxy } from 'agent-desk/proxy';

   const proxy = createAgentDeskProxy({ prefix: '/api/agent-desk', ensureRunning: true });
   // В HTTP-роутере: if (await proxy(req, res)) return;
   // auth-token подставляется только на сервере и никогда не попадает в браузер!
   ```
3. **Во фронтенде Studio (`agent-desk/viewport` — 0 зависимостей от Node.js):**
   ```ts
   import { createAgentDeskWebClient, attachViewportController } from 'agent-desk/viewport';

   const web = createAgentDeskWebClient({ apiPrefix: '/api/agent-desk' });
   const ctrl = attachViewportController({
     client: web,
     sessionId,
     container: containerRef.current,
     canvas: canvasRef.current, // Retina 2× <canvas> с binary /frame.jpg + metaOnly SSE
     autoFit: true,
     onState: (st) => setAgentState(st),
     onPinned: (audit) => attachElementChip(audit),
   });
   // ctrl.setPreset('mobile'), ctrl.setPinMode(true), ctrl.resolveHandoff(...), ctrl.destroy()
   ```
4. **In-process / Docker режим без HTTP (`agent-desk/core`):**
   Импортируйте `AgentDeskHub` / `BrowserPool` прямо в Node-воркер и подписывайтесь на `hub.sessions.subscribe(...)`.

Низкоуровневые HTTP/SSE эндпоинты (если нужен клиент на другом языке — Python/Go/Rust):

- `GET /health` — проверка состояния, `version`, `buildStamp`, `sessionsCount` (без токена, только loopback).
- `GET /api/state?sessionId=...&thumbs=1` — состояние сессий, approvals, handoffs, политик, профилей и снапшотов.
- `GET /api/sessions/:id/frame.jpg` — бинарный JPEG-кадр с `ETag` (`304 Not Modified`) и заголовками `X-Agent-Desk-Frame-{Width,Height,Ts}`.
- `GET /api/sessions/:id/stream?metaOnly=1` — лёгкий SSE-поток событий (`state`, `snapshot` без base64, `action`, `session_update`, `approval`, `handoff`, `focus`).
- `POST /api/sessions/:id/input` — прямой ввод (`click`, `insertText` с кириллицей, `key`, `wheel`).
- `POST /api/sessions/:id/configure` — смена `preset` (`mobile`/`tablet`/`desktop`), `viewport`, `lock`, `colorScheme`.
- `POST /api/sessions/:id/control` — `pause`, `resume`, `kill`, `save_profile`, `take_over`, `finish_live_window`.
- `POST /api/handoffs/:id/resolve` — завершение или отмена `handoff`.
- `POST /api/approvals/:id/resolve` — `approved_once`, `approved_remember`, `denied`.
- `POST /rpc/call` — прямой RPC-вызов любого метода хаба (`browser.start`, `desktop.inspect`, `desk.status`, ...).

Все запросы (кроме `/health`) требуют `Authorization: Bearer <token>` (либо заголовок `X-Agent-Desk-Token`, либо `?token=`, либо cookie `agent_desk_token`).

#### Уровень 4 — Мульти-агентная оркестрация и кастомные origin'ы
- Задайте `AGENT_DESK_ALLOWED_ORIGINS=https://app.your-company.local,http://127.0.0.1:5173`, чтобы разрешить CORS и `frame-ancestors` для вашего UI.
- Для изоляции нескольких независимых стендов переопределяйте `AGENT_DESK_DATA_DIR` и `AGENT_DESK_PORT`.
- Для каждого агента передавайте отдельный `label` / `clientName` и используйте `profile: "ephemeral"` для чистых тестов логина либо `profile: "dev"` для copy-on-write авторизованных сессий.

### Безопасность интеграции (обязательно!)
1. **Никогда не кладите `auth-token` в промпт или текстовые ответы LLM.** Передавайте токен только между вашим backend'ом и UI-слоем (как это делает app-only `observer_get_state` в Antigravity).
2. **Не возвращайте `Access-Control-Allow-Origin: *`** при проксировании через свой сервер.
3. Токен перегенерируется при каждом старте демона и хранится в `~/.agent-desk/auth-token` с правами `0600`.
4. Хранилище dev-паролей работает через macOS Keychain — не просите пользователей вставлять реальные прод-пароли в чат.
5. `deniedApps` жёстко блокирует `1Password`, `Keychain Access`, `Passwords`, `Bitwarden`, `KeePassXC`.

### Быстрая проверка в своём браузере
```bash
# Запустит демон и выведет авторизованный URL
agent-desk ui

# Откроет эталонный пример кастомного харнеса (подставьте токен и sessionId из вывода выше)
open "examples/custom-harness-embed.html?base=http://127.0.0.1:47821&token=<TOKEN>&sessionId=<SESSION_ID>"
```

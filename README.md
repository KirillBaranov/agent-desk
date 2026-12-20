<div align="center">

# Agent Desk

**Unified Computer Use + Browser MCP Hub with a live Retina 2× Observer & handoff loop.**

One shared local daemon for Antigravity, Claude Code, Cursor, Codex, Gemini CLI, Windsurf, Claude Desktop, and custom harnesses — no focus wars, no repeated dev logins, no secret leakage.

[![CI](https://github.com/KirillBaranov/agent-desk/actions/workflows/ci.yml/badge.svg)](https://github.com/KirillBaranov/agent-desk/actions/workflows/ci.yml)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![MCP + MCP Apps](https://img.shields.io/badge/MCP-stdio%20%2B%20ext--apps-5B94FF)](https://modelcontextprotocol.io)
[![Playwright](https://img.shields.io/badge/Playwright-Retina%202x-2EAD33?logo=playwright&logoColor=white)](https://playwright.dev)
[![macOS cua-driver](https://img.shields.io/badge/macOS-cua--driver-111827?logo=apple&logoColor=white)](https://github.com/trycua/cua)
[![Benchmarks 20/20](https://img.shields.io/badge/benchmarks-20%2F20%20PASS-22c55e)](benchmarks/CASES.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<br />

<img src="docs/assets/hero-custom-harness.png" alt="Agent Desk inline session card and interactive Retina 2× side drawer embedded in a custom chat harness" width="960" />

<sub>*Dogfooding: every Retina 2× screenshot in this README was captured live using Agent Desk itself.*</sub>

</div>

---

## Why Agent Desk

Most agent harnesses either lack built-in Computer Use or hijack your mouse, keyboard, and window focus every time two agents run in parallel. **Agent Desk** brings a Codex-style inline preview + side-pane experience to **every** MCP harness through one local hub:

- **Zero focus wars** — Browser sessions run inside isolated headless Playwright `BrowserContext`s (copy-on-write profiles, parallel-safe). Native macOS apps run in the background via [`cua-driver`](https://github.com/trycua/cua) (`AXUIElement` + `CGEventPostToPid`), with a serialized `FocusArbiter` that restores your previous frontmost app whenever foreground fallback is required.
- **Dev login vault (macOS Keychain)** — Store local stand credentials once in macOS Keychain (`agent-desk-dev-vault`). Agents trigger pull-based logins without ever seeing plaintext passwords or asking you to sign in again. Clean `ephemeral` contexts still land on `/login` for auth-form testing.
- **Codex-style live Observer & handoff loop** — Compact inline card in chat (`/card/session/:id` or `ui://desk/card.html`) opens a minimal, auto-fitting **Retina `2×`** interactive side drawer with direct mouse/keyboard/Cyrillic input, **Live window** cookie sync, **Pin element**, and a one-click **Action needed → Done — continue** handoff loop.
- **Real-world web inspection** — Device presets (`mobile` / `tablet` / `desktop`), `locale`, `timezoneId`, `colorScheme`, masked `extraHeaders`, responsive defect audit (overflow, header overlaps, clipped text, broken images, `4xx/5xx`), open **Shadow DOM** & same-origin **`iframe`** refs, and automatic download capture.
- **Secure by default** — Per-boot random session token (`0600`), strict loopback `Host` & `Origin` CORS allowlist (no `*`), private `0700`/`0600` directories and profiles, hard-blocked password managers (`deniedApps`), and zero auth tokens ever exposed in LLM context.

---

## Visual Tour

| Action-Needed Handoff (Retina `2×` Auto-Fit) | Minimalist `•••` Control Menu |
| :---: | :---: |
| <img src="docs/assets/observer-handoff.png" alt="Agent Desk Observer showing Action needed handoff strip over Local Dev Stand" width="320" /> | <img src="docs/assets/observer-menu.png" alt="Agent Desk Observer popover menu with viewport presets, Pin element, Pause, Save dev profile, Activity, and Vault" width="320" /> |
| Direct click, real keyboard + Cyrillic paste, `Done — continue`, `Save dev & continue`, or `Live ↗` headed Chromium handoff. | Switch `Fit \| Mob \| Tab \| Desk`, pin DOM elements to chat, pause/resume the agent, inspect logs, and manage Keychain credentials & policies. |

---

## Architecture

```text
[Antigravity / Claude Code / Cursor / Codex / Gemini CLI / Windsurf / Custom Harness]
                                   │ stdio MCP shim  (auto-starts & auto-upgrades daemon)
                                   ▼
                ┌──────────────────────────────────────────────────────┐
                │        Agent Desk Hub Daemon (127.0.0.1:47821)       │
                │  ├─ Auth token (0600) + loopback Host / Origin guard │
                │  ├─ SessionManager + Idle TTL Sweeper + SSE Bus      │
                │  ├─ FocusArbiter (FIFO foreground lease + restore)   │
                │  ├─ PolicyStore + KeychainVault (macOS Keychain)     │
                │  ├─ BrowserPool (Playwright 2× Retina, Shadow/iframe)│
                │  └─ DesktopBackend (cua-driver MCP + AX fallback)    │
                └──────────────────────────────────────────────────────┘
```

---

## Quickstart

### One-line installer (recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash
```

The installer checks Node.js `>=20`, installs Agent Desk into `~/.local/share/agent-desk`, adds `agent-desk` / `agent-desk-mcp` / `agent-desk-daemon` to `~/.local/bin`, installs Playwright Chromium, optionally installs `cua-driver` on macOS, shows detected harnesses, and **interactively offers to connect them** (with automatic `.bak.<timestamp>` backups, including full Antigravity plugin scaffolding).

Useful flags:

```bash
# Auto-connect all detected harnesses (with backups)
curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash -s -- --apply

# Connect only specific harnesses
curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash -s -- --apply --harnesses=claude-code,cursor

# Browser-only (skip macOS cua-driver prompt)
curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash -s -- --no-desktop

# Full flag list & uninstall instructions
curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash -s -- --help
```

Re-running the same `curl | bash` command updates an existing installation in place.

<details>
<summary><strong>Manual install from source</strong></summary>

```bash
git clone https://github.com/KirillBaranov/agent-desk.git
cd agent-desk
npm install
npm run build

node dist/cli/index.js doctor
node dist/cli/index.js setup --install-browser
node dist/cli/index.js setup --apply
node dist/cli/index.js ui --open
```

</details>

> **macOS desktop control (optional):** install [`cua-driver`](https://github.com/trycua/cua) and grant Accessibility & Screen Recording permissions (`cua-driver permissions grant`). On Linux and Windows, Agent Desk runs cleanly in browser-only mode.

---

## For AI Agents

Giving a coding agent access to Agent Desk? Point it at this section or let it self-configure safely.

### 1. Non-interactive setup & diagnostics

```bash
# Install, build, install Chromium, and connect MCP + agent-desk skill to all detected harnesses
curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash -s -- --apply --yes

# Machine-readable health, permissions, buildStamp & skill-link status
agent-desk doctor --json
```

### 2. Automatic Skill Discovery (`skills/agent-desk/SKILL.md`)

Running `install.sh` (with `--apply` or answering `y`) or `agent-desk setup --apply` automatically symlinks [`skills/agent-desk/SKILL.md`](skills/agent-desk/SKILL.md) (updating stale symlinks on upgrades without touching real directories):

| Harness | Auto-linked Skill Path |
| --- | --- |
| **Antigravity** | `~/.gemini/config/plugins/agent-desk/skills/agent-desk` |
| **Claude Code** | `~/.claude/skills/agent-desk` |
| **Cursor** | `~/.cursor/skills/agent-desk` |
| **Codex** | `~/.codex/skills/agent-desk` |
| **Gemini CLI** | `~/.gemini/skills/agent-desk` |
| **Cross-agent canonical** | `~/.agents/skills/agent-desk` |

*Custom harnesses / Windsurf / Claude Desktop:* load [`skills/agent-desk/SKILL.md`](skills/agent-desk/SKILL.md) directly into your agent's system prompt or skills loader.

### 3. Drop-in Operating Rules (`AGENTS.md` / `CLAUDE.md` / `.cursorrules`)

```markdown
## Agent Desk (Browser & macOS Desktop)
- Use `browser_*` for web apps, localhost stands, layout checks (`browser_inspect_layout`), and responsive presets (`browser_configure`). Sessions are isolated and never steal focus.
- Choose `profile: "ephemeral"` (default) when testing login/auth forms; use a saved profile (e.g. `profile: "dev"`) only when starting already signed in.
- Never ask the user to paste passwords into chat. Use `browser_auth_list` → `browser_auth_login` (passwords stay in macOS Keychain).
- Use `desktop_list_windows({ app })` → `desktop_inspect({ pid, windowId, query })` → `desktop_act` / `desktop_run_steps` for native macOS apps. Leave `delivery: "auto"` (background first).
- Save context tokens: pass `includeImage: false` during rapid DOM loops and `since: "latest"` for desktop AX diff reads.
- When human input is required (login, 2FA, captcha, review), call `desk_request_handoff` instead of passive text instructions (`wait: false` in Antigravity MCP Apps; `wait: true` in blocking CLI hosts).
- Never attempt to bypass macOS TCC prompts, CAPTCHAs, or `deniedApps` password managers (`1Password`, `Keychain Access`, `Passwords`, `Bitwarden`, `KeePassXC`).
```

### CLI Commands

| Command | Description |
| --- | --- |
| `agent-desk doctor [--json]` | Read-only check of Node, build artifacts, Chromium, `cua-driver` TCC permissions, file modes (`0700`/`0600`), daemon `buildStamp`, and detected harnesses |
| `agent-desk setup [--install-browser] [--harnesses=all\|none\|a,b] [--apply]` | Ensures private data dirs, optionally installs Chromium, and wires harness configs (dry-run by default; backs up files on `--apply`) |
| `agent-desk ui [sessionId] [--open]` | Starts daemon if needed and prints/opens an authenticated Observer URL |
| `agent-desk status` | Prints JSON health payload (`version`, `buildStamp`, `sessionsCount`, desktop driver status) |
| `agent-desk stop` / `agent-desk restart` | Gracefully stops or restarts the Hub Daemon with the current build |

---

## MCP Tools Reference

All tools are exposed over `stdio` by `dist/mcp/index.js`. Model-visible tools never receive plaintext passwords or the daemon `auth-token`.

### Desk & Observer (3 tools)

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `desk_open_observer` | Open the **Agent Desk** interactive side pane (`ui://desk/observer.html`) in MCP App hosts | `sessionId?` |
| `desk_request_handoff` | Show an **Action needed** card (`login`, `2fa`, `captcha`, `review`, `desktop_action`) so the user acts in-place and clicks **Done — continue** | `sessionId`, `kind`, `title`, `instructions`, `wait?`, `timeoutMs?` |
| `desk_session_status` | Return daemon health, active sessions, pending approvals, saved profiles, and optional `cua-driver` probe | `probeDesktop?` |

### Browser Automation & Layout Audit (9 tools)

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `browser_session_start` | Launch an isolated headless Chromium `BrowserContext` (`2×` Retina) with copy-on-write profile and renders an inline card | `url?`, `profile?`, `label?`, `preset?`, `viewport?`, `locale?`, `timezoneId?`, `colorScheme?`, `extraHeaders?`, `userAgent?`, `proxy?` |
| `browser_configure` | Switch viewport preset, dimensions, color scheme, or extra headers on a live session without losing cookies | `sessionId`, `preset?`, `viewport?`, `colorScheme?`, `extraHeaders?`, `reload?` |
| `browser_inspect_layout` | Detect horizontal overflow, header/nav overlaps, clipped text, broken images, `4xx/5xx` errors, computed styles & zoomed JPEG crop | `sessionId`, `selector?`, `ref?`, `x?`, `y?`, `crop?`, `checkOverflow?` |
| `browser_navigate` | Navigate an existing session to a new URL and return a fresh snapshot | `sessionId`, `url` |
| `browser_snapshot` | Capture fresh DOM/ARIA refs across the main document, **open Shadow DOM**, and **same-origin `iframe`s**, plus `downloads` & errors | `sessionId`, `includeImage?`, `maxElements?` |
| `browser_act` | Interact with elements (`click`, `fill`, `press`, `select`, `scroll`, `wait_for`, `upload`, `drag`, `eval`, `switch_tab`); auto-tracks OAuth popups | `sessionId`, `action`, `ref?`, `selector?`, `targetRef?`, `targetSelector?`, `value?`, `key?`, `direction?`, `amount?`, `text?`, `files?`, `expression?`, `tabIndex?`, `timeoutMs?`, `includeImage?` |
| `browser_auth_list` | List saved dev credentials (**metadata only** — never passwords) | `origin?` |
| `browser_auth_login` | Pull password inside the daemon from macOS Keychain, fill form, and submit (origin-guarded & approval-gated) | `sessionId`, `credentialId` |
| `browser_session_close` | Close context and optionally persist updated cookies/localStorage to a named profile | `sessionId`, `saveProfile?` |

### macOS Background Desktop (4 tools)

| Tool | Purpose | Key Parameters |
| --- | --- | --- |
| `desktop_list_windows` | List open macOS windows (filter by `app` when possible) | `app?`, `onScreenOnly?` |
| `desktop_inspect` | Read AX tree + background JPEG screenshot (supports narrowed `query`, shallow fallback, `since: "latest"` diff) | `pid`, `windowId`, `app?`, `sessionId?`, `query?`, `maxElements?`, `maxDepth?`, `timeoutMs?`, `since?`, `includeScreenshot?` |
| `desktop_act` | Run a single desktop action (`click`, `double_click`, `right_click`, `type_text`, `set_value`, `press_key`, `hotkey`, `scroll`, `launch_app`, `bring_to_front`) | `action`, `app?`, `pid?`, `windowId?`, `sessionId?`, `elementToken?`, `x?`, `y?`, `text?`, `value?`, `key?`, `keys?`, `direction?`, `delivery?`, `returnDiff?` |
| `desktop_run_steps` | Execute a multi-step `cua-driver` batch in one round-trip with policy & `FocusArbiter` enforcement | `steps`, `app?`, `pid?`, `windowId?`, `sessionId?`, `delivery?`, `observe?`, `delayMs?` |

<details>
<summary><strong>App-only UI tools (12) & MCP App resources (2)</strong></summary>

Hidden from LLM context (`ui.visibility: ["app"]`) and used exclusively by `ui://desk/observer.html` and `ui://desk/card.html`:

`observer_get_state`, `observer_get_frame`, `observer_session_control`, `observer_resolve_approval`, `observer_resolve_handoff`, `observer_reload_page`, `observer_save_dev_credential`, `observer_delete_credential`, `observer_manage_policy`, `observer_pick_element`, `observer_set_viewport`, `observer_interactive_input`.

**UI Resources (`text/html;profile=mcp-app`):**
- `ui://desk/card.html` — compact inline session card / active session list
- `ui://desk/observer.html` — full interactive Retina `2×` Observer pane

</details>

---

## SDK for Custom Harnesses (No MCP or `iframe` Required)

Embed Agent Desk directly into internal platforms (such as **KB Labs Agents + Studio**, Electron apps, or custom web chats) while sharing the exact same daemon, `FocusArbiter`, profiles, and Keychain vault with every other harness:

| Subpath | Environment | Purpose |
| --- | --- | --- |
| `agent-desk/client` | Node / Backend | Typed `AgentDeskClient` over HTTP RPC, binary `/frame.jpg`, `metaOnly` SSE, `defaultNamespace`, Vault CRUD & Playwright traces (zero MCP) |
| `agent-desk/viewport` | Browser (pure, 0 Node deps) | `createAgentDeskWebClient` + headless `attachViewportController` with **dual-mode binary WebSocket (`preview` ~5 FPS ↔ `interactive` 60 FPS Retina `2×`)**, `<canvas>` (`createImageBitmap`), drag/hover/Cyrillic/`Cmd+V`, Auto-Fit & pin mode |
| `agent-desk/proxy` | Node Backend | Zero-dep `createAgentDeskProxy` (HTTP/SSE + `.handleUpgrade` WebSocket) with server-side Bearer auth & optional `namespace` scoping |
| `agent-desk/core` | Node (in-process) | `AgentDeskHub`, `BrowserPool`, `DesktopBackend`, `FocusArbiter`, `PolicyStore`, `KeychainVault` |
| `agent-desk/types` | Any | Shared TypeScript contracts |

```ts
// Backend agent tool loop (no MCP)
import { AgentDeskClient } from 'agent-desk/client';
const desk = new AgentDeskClient();
const { session } = await desk.startBrowser({ url: 'http://localhost:3000', label: 'Studio Check' });
const frame = await desk.fetchFrameBytes(session.id); // raw JPEG bytes + ETag/304

// Studio server proxy (keeps auth-token off the browser)
import { createAgentDeskProxy } from 'agent-desk/proxy';
const proxy = createAgentDeskProxy({ prefix: '/api/agent-desk', ensureRunning: true });

// Custom React / UI Kit frontend (<canvas> instead of iframe)
import { createAgentDeskWebClient, attachViewportController } from 'agent-desk/viewport';
const web = createAgentDeskWebClient({ apiPrefix: '/api/agent-desk' });
const ctrl = attachViewportController({ client: web, sessionId: session.id, container, canvas });
```

## Harness Compatibility & Custom Embedding

| Harness | Config | Inline Card & Side Pane | Handoff Resume |
| --- | --- | :---: | :---: |
| **Antigravity** | Plugin (`~/.gemini/config/plugins/agent-desk`) | Native MCP App (`card.html` + `aux_pane`) | Auto (`sendMessage`) |
| **Claude Code** | `~/.claude.json` + skill | Browser (`agent-desk ui --open`) | Blocking (`wait: true`) |
| **Cursor** | `~/.cursor/mcp.json` + skill | Browser (`agent-desk ui --open`) | Blocking (`wait: true`) |
| **Codex CLI / App** | `~/.codex/config.toml` + skill | Browser (`agent-desk ui --open`) | Blocking (`wait: true`) |
| **Gemini CLI** | `~/.gemini/settings.json` + skill | Browser (`agent-desk ui --open`) | Blocking (`wait: true`) |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` | Browser (`agent-desk ui --open`) | Blocking (`wait: true`) |
| **Claude Desktop** | `claude_desktop_config.json` | Browser (`agent-desk ui --open`) | Blocking (`wait: true`) |
| **Custom Harness** | MCP / HTTP RPC + `iframe` + SSE | `/card/session/:id` + `/embed/session/:id?chrome=minimal` | `postMessage` (`handoff_completed`) |

See **[docs/HARNESS_INTEGRATION.md](docs/HARNESS_INTEGRATION.md)** (RU) for the full comparison vs Codex's built-in Computer Use, copy-paste configs, and **4 tiers of custom harness embedding**, plus the working reference page at **[examples/custom-harness-embed.html](examples/custom-harness-embed.html)**.

---

## Security Model

- **Per-boot authentication:** Daemon writes a random 256-bit token to `~/.agent-desk/auth-token` (`0600`) on startup. Every `/rpc/call`, `/api/*`, SSE stream, and HTML route rejects missing/invalid tokens with `401`.
- **No wildcard CORS / DNS rebinding guard:** Only loopback `Host` headers are accepted; `Origin` must be loopback or explicitly listed in `AGENT_DESK_ALLOWED_ORIGINS`. Cross-site cookie requests are rejected (`403`).
- **Private local state:** `~/.agent-desk`, `profiles/`, and `downloads/` are created with mode `0700`; `policies.json`, `credentials.json`, and saved profile JSONs use `0600`.
- **Hard-blocked OS targets:** `1Password`, `1Password 7`, `Keychain Access`, `Passwords`, `Bitwarden`, and `KeePassXC` are denied by default via `deniedApps`.
- **Keychain-only dev vault:** Passwords are stored exclusively in macOS Keychain and filled inside the daemon on allowed dev origins (`localhost`, `127.0.0.1`, `*.local`). They never enter JSON files, logs, or LLM context.

---

## Benchmarks & Tests

```bash
npm test       # 5 unit/integration suites (BrowserPool, FocusArbiter, KeychainVault, PolicyStore, HTTP Security)
npm run bench  # 20 isolated end-to-end benchmarks (B1–B19, incl. B5b LuLu query & B18/B19 security/Shadow/iframe/download)
```

Latest verified run: **`5/5` tests PASS**, **`20/20` benchmarks PASS** (`18.0s`):
- Parallel browser isolation (`B1`): `0` focus steals, `maxSnapKiB=40.2`, `actP95Ms=373`
- Background macOS `LuLu Rules` inspection (`B5`/`B5b`): `inspectMs=497`, `snapKiB=157.1`, `focusStolen=false`, `foundFilter=true`
- Live SSE inline Retina `2×` frame (`B16`): `110 ms` (`960×1440` @ `480×720`)
- Security & permissions (`B18`): `401` unauth API/UI, `403` evil `Origin`, `0700`/`0600` modes
- Shadow DOM, same-origin `iframe` & downloads (`B19`): all verified end-to-end

Full criteria and SLOs: [benchmarks/CASES.md](benchmarks/CASES.md).

---

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENT_DESK_PORT` | `47821` | Hub Daemon listen port on `127.0.0.1` |
| `AGENT_DESK_DATA_DIR` | `~/.agent-desk` | Profiles (`0700`), downloads (`0700`), policies, credentials metadata, `auth-token` (`0600`), PID |
| `AGENT_DESK_ALLOWED_ORIGINS` | unset | Comma-separated extra allowed origins for CORS & `frame-ancestors` |
| `AGENT_DESK_SESSION_TTL_MS` | `1800000` (30m) | Idle auto-close TTL for running browser sessions (`0` disables) |
| `AGENT_DESK_PROXY` | unset | Optional HTTP/SOCKS proxy for headless Chromium |
| `AGENT_DESK_PROXY_BYPASS` | `localhost,127.0.0.1,*.local` | Comma-separated proxy bypass list |
| `CUA_DRIVER_BIN` | `~/.local/bin/cua-driver` | Path to `cua-driver` binary (macOS desktop control) |

---

## Contributing, Security & License

- **Contributing:** see [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- **Security:** report vulnerabilities privately per [SECURITY.md](SECURITY.md).
- **Changelog:** see [CHANGELOG.md](CHANGELOG.md).

Created by **Kirill Baranov** ([@KirillBaranov](https://github.com/KirillBaranov)) · Released under the [MIT License](LICENSE).

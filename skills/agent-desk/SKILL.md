---
name: agent-desk
description: Operate the local Agent Desk MCP Hub (`agent-desk_hub`) for parallel isolated headless browser sessions, background macOS desktop control via `cua-driver`, macOS Keychain dev logins, trust/approval policies, and the live Observer preview UI. Use when checking web apps or localhost stands without stealing focus, signing into dev environments safely, or inspecting and operating native macOS apps (such as LuLu or System Settings) in the background.
---

# Agent Desk

Agent Desk is a unified local Computer Use + Browser MCP Hub (`127.0.0.1:47821`) shared across harnesses (Antigravity, Gemini CLI, Claude Code, Codex, and custom web UIs). It keeps parallel agents from fighting over macOS focus, stores dev login passwords only in macOS Keychain, and streams live session snapshots to the Observer preview.

## Quick Routing

| Task | Toolset | Why |
| --- | --- | --- |
| Check web apps, localhost dev stands, UI states, console errors | `browser_*` | Runs in isolated headless Chromium contexts — zero focus steal, full parallelism across agents. |
| Inspect or operate native macOS apps (e.g., LuLu, System Settings, utilities) | `desktop_*` | Uses `cua-driver` background delivery (AX tree + `CGEventPostToPid`) with `FocusArbiter` serialization for foreground fallback. |
| Show live preview or approval cards to the user | `desk_open_observer` | Opens the **Agent Desk** MCP App pane (`ui://desk/observer.html`) with live snapshots, Pause/Resume/Kill/Take Over, and approvals. |
| Check daemon health, active sessions, or `cua-driver` TCC permissions | `desk_session_status` | Pass `{ "probeDesktop": true }` to verify `cua-driver` connectivity and Accessibility/Screen Recording grants. |

## Observer & Handoff Workflow

1. `browser_session_start` and `desktop_inspect` automatically render a **compact Codex-style inline preview card** (`ui://desk/card.html`) in chat. Clicking it opens the full interactive side pane.
2. When you need the user to act (sign in, 2FA, captcha, visual review, or a desktop click), call **`desk_request_handoff({ sessionId, kind, title, instructions, wait? })`** instead of leaving passive text instructions:
   - Opens/updates the **Agent Desk** side pane with a prominent **Action needed** card and **Done — continue** / **Save dev & continue** / **Live window** / **Cancel** buttons.
   - Use `wait: false` in interactive MCP App hosts like Antigravity (clicking **Done — continue** wakes the agent automatically via `sendMessage`).
   - Use `wait: true` in blocking CLI harnesses so the tool call resumes automatically once the user clicks Done.
3. Call `desk_open_observer({})` (or pass `{ "sessionId": "<id>" }`) anytime you want to open the live **Agent Desk** side pane directly.
   - In the Observer, the user can:
     - Click directly on the live browser preview and type on their real keyboard (including Cyrillic & `Cmd+V` paste) — no separate text input box needed. Use **Live window** to pop open a real headed Chromium window hydrated with the session's cookies for heavy OAuth/2FA/captcha flows; closing it (or clicking **Sync & close**) automatically syncs cookies back to the headless session.
     - Switch between parallel browser/desktop sessions, switch viewports (**Mob / Tab / Desk**), or toggle **Pin element** to attach a clicked element's selector/rect/overflow/styles to chat (`updateModelContext`).
     - Use the collapsible **Activity** and **Vault & Policies** drawers to review logs, manage saved Keychain logins (add/delete), and revoke `trustedApps` / `allowedDevOrigins`.
4. For KB Labs Agents, custom web harnesses, or CLI agents without MCP Apps:
   - Never expose `~/.agent-desk/auth-token` in LLM prompts; broker it between backend and UI (`agent-desk ui` prints an authenticated URL).
   - Compact inline card: `http://127.0.0.1:47821/card/session/<sessionId>?mode=web&token=<TOKEN>` (emits `postMessage` `type: "open_session"`)
   - Clean iframe embed (Retina `2×` Auto-Fit + direct click/type): `http://127.0.0.1:47821/embed/session/<sessionId>?mode=web&chrome=minimal&token=<TOKEN>`
   - Standalone UI: `agent-desk ui --open`
   - SSE stream: `http://127.0.0.1:47821/api/sessions/<sessionId>/stream?token=<TOKEN>`
   - See `docs/HARNESS_INTEGRATION.md` and `examples/custom-harness-embed.html`.

## Browser Workflow (`browser_*`)

Every browser session is an isolated Playwright `BrowserContext` (headless `1280×800`).

1. **Choose the right profile:**
   - `profile: "ephemeral"` (default): clean cookies and `localStorage`. Use this whenever testing login/signup forms, auth errors, or unauthenticated views so saved cookies do not bypass the flow.
   - `profile: "dev"` (or another saved name): **copy-on-write** clone of `~/.agent-desk/profiles/<name>.json`. Multiple parallel sessions can use `"dev"` at the same time without locking or clobbering each other.
2. **Start, configure, and act:**
   - `browser_session_start({ url, profile, label, preset?, viewport?, locale?, timezoneId?, colorScheme?, extraHeaders?, userAgent? })` → supports device presets (`mobile`=390×844@2x touch, `tablet`=768×1024@2x, `desktop`=1440×900), `locale` (sets `Accept-Language` + `navigator.language`), `timezoneId`, `colorScheme`, and per-context `extraHeaders` (sensitive headers like `Authorization` are masked in logs). Returns `sessionId`, DOM/ARIA element refs (`b1`, `b2`, … with `type="password"` masked as `***`), console/network errors, and a JPEG screenshot.
   - `browser_configure({ sessionId, preset?, viewport?, colorScheme?, extraHeaders?, reload? })` → switch viewport, dark/light theme, or headers on an existing session without losing cookies.
   - `browser_inspect_layout({ sessionId, selector?, ref?, x?, y?, crop?, checkOverflow? })` → responsive defect audit: detects horizontal overflow, overflowing elements, header/nav overlaps, clipped text, broken images, and `4xx`/`5xx` network errors. When given `selector`, `ref`, or `(x, y)`, returns `computedStyles` and a zoomed JPEG crop of that exact element/region.
   - `browser_navigate({ sessionId, url })` → navigate to a new URL.
   - `browser_snapshot({ sessionId, includeImage?, maxElements? })` → refresh refs across the main page, **open Shadow DOM**, and **same-origin `iframe`s** (refs include `shadow` / `frame:<name>` tags and captured `downloads`). Pass `includeImage: false` when only reading structure to save tokens.
   - `browser_act({ sessionId, action, ref?, selector?, targetRef?, targetSelector?, value?, key?, direction?, amount?, text?, timeoutMs?, files?, expression?, tabIndex?, includeImage? })` → supports `click`, `fill`, `press`, `select`, `scroll`, `wait_for`, `upload` (`files`), `drag`, `eval` (`expression`), and `switch_tab`. OAuth popups and `target="_blank"` tabs are tracked and auto-focused automatically (returning to the opener when a popup closes). Pass `includeImage: false` during rapid DOM loops to save context tokens.
3. **Close cleanly:**
   - `browser_session_close({ sessionId, saveProfile? })` → closes the context and releases resources. Pass `saveProfile: "dev"` only when intentionally persisting updated auth cookies/localStorage for future sessions.

## Dev Logins & macOS Keychain (`browser_auth_*`)

Never ask the user to paste dev passwords into chat, and never try to echo or log secrets.

1. Call `browser_auth_list({ origin: "http://localhost:3000" })` — returns **metadata only** (`id`, `origin`, `label`, `username`, `autoApprove`), never passwords.
2. If a matching credential exists and you need to sign in (rather than test the login form manually), call `browser_auth_login({ sessionId, credentialId })`.
   - The daemon validates that the page origin matches the credential origin and `allowedDevOrigins` (defaults: `localhost`, `127.0.0.1`, `*.local`). Production domains are blocked unless explicitly added by the user.
   - If `autoApprove` is `false`, the session switches to `waiting_approval` and raises an approval card in the Observer. Wait for the user to choose **Allow once**, **Remember & allow**, or **Deny**.
   - The password is read from macOS Keychain (`agent-desk-dev-vault`) and filled entirely inside the daemon; only `{ ok, urlAfter, titleAfter, label }` returns to the model.
3. If no credential is saved yet, ask the user to save it via **+ Dev Login** in the Observer pane (or open `http://127.0.0.1:47821/ui`).

## Desktop Workflow (`desktop_*`)

Powered by `cua-driver` (`~/.local/bin/cua-driver`) with `PolicyStore` and `FocusArbiter`.

1. **Discover windows first (read-only):**
   - Call `desktop_list_windows({ app: "LuLu" })` — always filter by `app` when possible instead of listing every window on the host.
   - Note the exact `pid`, `window_id`, and `app_name`.
2. **Inspect narrowly in the background:**
   - Call `desktop_inspect({ pid, windowId, app, query?, maxElements?, maxDepth?, timeoutMs?, since?, includeScreenshot? })`.
   - Use `query` (case-insensitive substring, e.g. `"Filter"` or `"Allow|Block"`) to shrink large AX trees and get stable `element_token` handles (`<snapshot_id>:<row>`). `query` automatically raises `timeout_ms` (default 5000 ms) and performs a shallow (`max_depth: 5`) + deeper retry if a large table truncates before top-level toolbars.
   - Use `since: "latest"` with `includeScreenshot: false` on follow-up reads to get a compact AX diff instead of re-sending the entire tree.
   - `desktop_inspect` works even on `[off-screen]` windows and streams the JPEG screenshot to the Observer without stealing focus.
3. **Act safely (background first, batch when possible):**
   - Prefer `desktop_run_steps({ app?, pid?, windowId?, steps, observe: true })` for multi-step desktop flows (or single action + `observe: true` diff) to cut LLM round-trips. Steps support `element_token` or target-by-`role`/`name`, plus `wait_for`/`expect` checks.
   - For single actions, use `desktop_act` with `elementToken` over raw `x, y` pixels. Leave `delivery: "auto"` (default): tries background delivery first; falls back to foreground only when necessary, serialized through `FocusArbiter` so concurrent agents never interrupt each other, and restores the user's previous frontmost app afterward. Post-action Observer preview refreshes use `display_only: true` so existing `element_token`s stay valid. Pass `returnDiff: true` when you want a compact `since: "latest"` AX diff right after the action.
   - **Policies & approvals:** Password managers (`1Password`, `Keychain Access`, `Passwords`, `Bitwarden`, `KeePassXC`) are blocked by `deniedApps`. Any app not yet in `trustedApps` pauses on `waiting_approval` and shows an **Allow once / Trust `<App>` / Deny** card in the Observer.
   - **If `desktop_act` waits for approval:** tell the user briefly which app/action is awaiting approval in the Agent Desk Observer pane. Do not spam duplicate retries.
   - **Avoid `desktop_act` on browsers** unless inspecting browser chrome/OS dialogs; use `browser_*` for web pages.

## Troubleshooting

- **Check status:** Run `agent-desk doctor` (or `desk_session_status({ probeDesktop: true })` / `curl http://127.0.0.1:47821/health`).
- **`401 Unauthorized` on HTTP routes:** Open Observer via `agent-desk ui --open` or pass `Authorization: Bearer $(cat ~/.agent-desk/auth-token)`.
- **Stale daemon after rebuild:** Run `agent-desk restart` (MCP also auto-restarts idle daemons when `buildStamp` changes).
- **Missing macOS permissions (`accessibility: false` or `screenRecording: false`):** Ask the user to run `cua-driver permissions grant` and toggle switches in System Settings → Privacy & Security. Never attempt to bypass TCC prompts.
- **Session stuck in `paused`:** The user paused it in the Observer; wait until resumed before calling mutating tools.
- **External site times out in `browser_session_start`:** Check whether local firewall/proxy rules (e.g., LuLu or VPN) block headless Chromium (`chrome-headless-shell`).
- **Stale `element_token` or `ref`:** Re-run `desktop_inspect` or `browser_snapshot` and use the newly issued token/ref.

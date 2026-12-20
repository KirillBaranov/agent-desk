# Agent Desk Benchmark Suite

Repeatable end-to-end benchmarks exercising the real MCP stdio server (`dist/mcp/index.js`), auto-spawned Hub Daemon (`dist/daemon/index.js`), Playwright `BrowserPool`, macOS Keychain vault, `PolicyStore`, `FocusArbiter`, SSE stream, and `cua-driver` desktop backend.

Runs completely isolated on an ephemeral localhost port, temporary `AGENT_DESK_DATA_DIR`, and scoped Keychain service (`agent-desk-bench-<ts>`) so it never touches `~/.agent-desk/` or the live daemon on `127.0.0.1:47821`.

Run with:

```bash
npm run build && npm run bench
```

Latest scorecard is written to `benchmarks/results/latest.json` and `benchmarks/results/run-<iso>.json`.

## Automated Benchmarks (`B1`–`B19`)

| ID | Benchmark | What it verifies | Pass Criteria / SLO |
| --- | --- | --- | --- |
| **B1** | Parallel Browser Isolation & Zero Focus Steal | 3 isolated browser sessions run concurrently against `/counter?agent=<name>`, click `+1` independently, verify `localStorage` isolation and frontmost macOS app unchanged. | 0 cross-session leaks, 0 focus steals, JPEG snapshot < 150 KiB, p95 `browser_act` recorded. |
| **B2** | Dev Keychain Auth vs Clean Auth-Form Testing | `ephemeral` session lands on `/login` and tests invalid credentials; `browser_auth_list` returns metadata only (0 password leaks anywhere); `browser_auth_login` (`autoApprove: true`) signs in; `browser_session_close({ saveProfile: "bench-dev" })` lets 2 parallel sessions reuse `"bench-dev"` copy-on-write on `/dashboard`. | 0 password leaks in tool text / structuredContent / `credentials.json`; 2 parallel clones land authenticated on `/dashboard`. |
| **B3** | Approval Gate & Remember-Choice Policy | (a) `browser_auth_login` (`autoApprove: false`) enters `waiting_approval`, surfaces pending request in `GET /api/state`, resolves via `approved_remember`, and second login runs with 0 prompts. (b) `desktop_act` on `1Password` is blocked immediately by `deniedApps`. (c) `desktop_act` on untrusted `LuLu` raises a `desktop_app` approval and `denied` aborts cleanly with 0 OS clicks. | All 3 policy paths enforce expected transitions and persist remember-choice. |
| **B4** | Observer Controls (Pause / Resume / Kill) | `pause` blocks `browser_act` with a clear paused error; `resume` unblocks actions; `kill` closes context and removes session from active list. | Pause blocks, resume unblocks, kill removes active session. |
| **B5** | Background macOS Desktop Inspection (`cua-driver`) | Captures frontmost app before/after, lists windows, inspects a real non-sensitive window (prefers `LuLu Rules`, else any safe non-sensitive window) in background mode. | Returns AX tree + JPEG < 350 KiB, 0 focus steals. |
| **B5b** | Narrowed Query Search (`LuLu Rules`) | When `LuLu Rules` is open, runs `desktop_inspect({ query: "Filter" })` to verify the AX walk finds the `Filter Rules` search field instead of timing out before the toolbar. | Matches `"Filter"` in returned AX text (exposes baseline `timeout_ms` truncation gap when failing). |
| **B6** | MCP App Hygiene & Failed-Goto Cleanup | Reads `ui://desk/observer.html`, checks MIME, size, and zero external `<script>`/`<link>` tags (strict default CSP). Checks `observer_get_state` serialized payload < 1 MiB. Calls `browser_session_start("http://127.0.0.1:1")` and confirms 0 ghost sessions remain. | MIME `text/html;profile=mcp-app`, HTML < 500 KiB, 0 external script/link URLs, `observer_get_state` < 1 MiB, 0 ghost sessions. |
| **B7** | Console Error Capture & Dynamic SPA Wait | Navigates to `/spa` (logs `console.error("BENCH_CONSOLE_ERR")` and appends `"Delayed Ready"` after 400ms), calls `browser_act({ action: "wait_for", text: "Delayed Ready" })`, verifies snapshot surfaces both the button and console error. | Dynamic node found and `BENCH_CONSOLE_ERR` captured in snapshot text. |
| **B8** | External Harness SSE Live Stream Latency | Connects to `GET /api/sessions/all/stream`, executes `browser_act`, measures time until `action` and `snapshot` SSE events arrive. | Both `action` and `snapshot` SSE events arrive in < 1500 ms. |
| **B9** | Multi-Client Shared Daemon Concurrency | Connects a second simultaneous MCP stdio client to the same isolated Hub Daemon; both launch browser sessions concurrently and see each other's sessions via `desk_session_status`. | 0 transport/RPC errors, 2 shared sessions visible to both clients. |
| **B10** | Desktop AX Diff Read & `desktop_run_steps` Policy Gate | Runs `desktop_inspect` followed by `since: "latest"` (`includeScreenshot: false`) on a real window (verifies compact diff smaller than full read); confirms `desktop_run_steps` blocks `1Password` and aborts denied `LuLu` batch with 0 OS clicks. | Compact diff returned, `1Password` blocked, denied `LuLu` aborted cleanly. |
| **B11** | Responsive Layout Audit, Crop & Viewport Switch | Opens `/responsive` on `mobile` (`390×844`): verifies `browser_inspect_layout` detects horizontal overflow, overlapping header buttons, broken image, 404 network error, returns zoomed JPEG crop of `#site-header`, and resolves element by `(x, y)` click; switches to `desktop` via `browser_configure` and confirms overflow & overlap drop to `0`. | Mobile defects detected + crop JPEG returned; desktop clears overflow & overlap. |
| **B12** | Parallel Locale, Timezone, Dark Mode & Custom Headers | Opens 2 parallel sessions to `/headers-echo` (`ru-RU`/`Europe/Moscow`/`dark`/`X-Feature-Flag: beta` vs `en-US`/`UTC`/`light`/`X-Feature-Flag: control`, with secret `Authorization` header); verifies strict per-session isolation and masked `Authorization` in Observer action log. | Zero cross-session leakage, secret never appears in logs. |
| **B13** | Interactive Manual Take-Over (`Control`) & Profile Save | Opens `/login`, pauses session, clicks and types credentials + `Enter` directly through `POST /api/sessions/:id/input` (exact Observer Control path), lands on `/dashboard`, saves profile `"manual-dev"`, and verifies a new session with `profile: "manual-dev"` lands authenticated. | Manual input works while paused; saved profile reuses auth. |
| **B14** | OAuth Popup Auto-Switch, File Upload & JS Eval | Opens `/advanced`, triggers OAuth popup (`window.open`), verifies auto-switch to `/popup`, confirms popup closes and auto-returns to `/advanced` with `OAUTH_OK`, uploads a temp file via `upload`, and verifies `eval`. | Popup auto-focus & return work, upload filename matches, eval returns state. |
| **B15** | Policy Revoke & Keychain Credential Delete | Trusts and revokes an app via `POST /api/policies`, confirms `1Password` stays blocked, saves and deletes a Keychain credential via `/api/credentials`. | Policy & vault lifecycle works cleanly. |
| **B16** | Cyrillic `insertText`, Minimal Embed & Direct SSE Frames | Verifies `/embed/session/<id>?mode=web&chrome=minimal` returns 200 with iframe headers, inserts Cyrillic text (`"Привет мир"`) via `insertText`, and receives inline `event: snapshot` frame data over SSE (< 500 ms). | Minimal embed OK, Cyrillic preserved, inline SSE snapshot frame < 500 ms. |
| **B17** | Agent Handoff Loop & Compact Inline Card | Verifies `ui://desk/card.html` (MIME `text/html;profile=mcp-app`, < 450 KiB, 0 external script/link tags) and `/card/session/<id>?mode=web` HTTP 200 + `frame-ancestors`; verifies non-blocking `desk_request_handoff({ wait: false })` + `saveProfile: "handoff-dev"` resolution and blocking `desk_request_handoff({ wait: true })` resume. | Card CSP OK, non-blocking & blocking handoffs resolve cleanly. |
| **B18** | Localhost Auth, Origin/Host Guard & File Permissions | Verifies unauthenticated `/api/state` and `/ui` return `401`, disallowed `Origin` returns `403`, `/health` stays public without leaking token, and `dataDir`/`profilesDir` are `0700` while `auth-token` is `0600`. | Strict localhost auth enforced and private permissions set. |
| **B19** | Shadow DOM, Same-Origin iframe & Download Capture | Opens `/shadow-iframe`, verifies `browser_snapshot` surfaces both `(shadow)` and `(frame:editor-frame)` refs, interacts with both via `browser_act`, clicks `Download Report`, and verifies `report.txt` is captured on disk and listed in `downloads`. | Shadow click, iframe fill/click, and download capture all succeed. |

## Interactive / Human-in-the-Loop Benchmarks (`M1`–`M3`)

Run manually inside Antigravity with the **Agent Desk** side pane open:

- **M1 — Live `LuLu` Approval Card + Background Typing:** Ask the agent to type a filter string into `LuLu Rules`. Verify the **Allow once / Trust LuLu / Deny** card appears in the Observer pane, click **Allow once**, and confirm the filter updates with zero cursor hijack or focus steal.
- **M2 — Live `+ Dev Login` Keychain Save:** Open **+ Dev Login** in the Observer pane, save a local dev stand credential (e.g., `http://localhost:3000`), and ask an agent to call `browser_auth_list` → `browser_auth_login` without ever pasting the password in chat.
- **M3 — Live `Take over` + Profile Clone:** Click **Take over** on a browser session, sign in manually, click **Save dev profile**, then start 2 parallel agents with `profile: "dev"` and confirm both land authenticated without fighting over focus.

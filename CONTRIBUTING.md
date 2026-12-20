# Contributing to Agent Desk

Thank you for helping improve **Agent Desk**! Whether you are fixing a bug, adding harness support, polishing the Observer UI, or improving documentation, contributions are welcome.

## Development Setup

```bash
git clone https://github.com/KirillBaranov/agent-desk.git
cd agent-desk
npm install
npx playwright install chromium
npm run build
npm test
```

> **macOS desktop control:** optional during development. Install [`cua-driver`](https://github.com/trycua/cua) and run `cua-driver permissions grant` only when working on `src/daemon/desktop-backend.ts`.

## Repository Layout

| Path | Responsibility |
| --- | --- |
| `src/shared/` | Shared config, `buildStamp`, and TypeScript contracts |
| `src/daemon/` | Hub Daemon: HTTP/SSE server, auth guard, `BrowserPool`, `DesktopBackend`, `FocusArbiter`, `PolicyStore`, `KeychainVault` |
| `src/mcp/` | Thin `stdio` MCP server, `DaemonClient` (auto-start & stale-build restart), and MCP App resource registration |
| `src/cli/` | `agent-desk` CLI (`doctor`, `setup`, `ui`, `status`, `stop`, `restart`) |
| `src/ui/` | Compact inline card (`card.html`) and interactive Retina `2×` Observer (`observer.html`) |
| `skills/agent-desk/` | Canonical `SKILL.md` symlinked into supported harnesses |
| `tests/` | Fast unit & integration tests (`node:test` via `tsx`) |
| `benchmarks/` | Isolated end-to-end benchmark suite (`B1`–`B19`) and fixture server |
| `docs/` | Integration guides and README visual assets |
| `examples/` | Self-contained custom harness embed reference |

## Verification Before Opening a PR

```bash
npx tsc --noEmit
npm run build
bash -n install.sh
npm test
```

When changing browser automation, desktop control, security headers, SSE streaming, or MCP App UI, also run the isolated benchmark suite (on macOS):

```bash
npm run bench
```

## Guidelines

- **Keep changes minimal and focused.** Avoid unrelated refactors or unnecessary dependencies.
- **Strict TypeScript:** no `as any`, `@ts-ignore`, or silent error swallowing in security-critical paths.
- **Security first:**
  - Never expose `~/.agent-desk/auth-token`, cookies, or plaintext passwords in LLM-visible tool responses, logs, tests, or screenshots.
  - Never reintroduce `Access-Control-Allow-Origin: *` or weaken loopback `Host` / `Origin` checks.
  - Keep `deniedApps` password-manager protections intact.
- **Installer hygiene:** keep `install.sh` idempotent, safe on non-TTY pipes, and always create `.bak.<timestamp>` backups before touching user harness configs.
- **UI assets:** if changing Observer or card UI, verify dark mode rendering at `480px` width and keep inline bundles self-contained (zero external `<script>` / `<link>` URLs).
- **Tests:** add a focused regression test in `tests/` (or benchmark in `benchmarks/`) for bug fixes and new capabilities.

## Submitting a Pull Request

1. Create a feature branch from `main`.
2. Keep commits clear and concise (Conventional Commits preferred: `feat:`, `fix:`, `docs:`, `chore:`).
3. Fill out the PR template checklist and confirm CI passes across Linux (`Node 20`, `Node 22`) and macOS (`Node 22`).

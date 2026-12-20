# Changelog

All notable changes to **Agent Desk** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-20

### Added
- One-line `curl | bash` installer (`install.sh`) with prerequisite checks, Chromium installation, macOS `cua-driver` prompt, interactive harness wiring, and `.bak.<timestamp>` backups.
- `agent-desk` CLI (`doctor`, `setup`, `ui`, `status`, `stop`, `restart`) with full Antigravity plugin scaffolding and cross-agent canonical skill linking (`~/.agents/skills/agent-desk`).
- Localhost security hardening: per-boot 256-bit `auth-token` (`0600`), loopback `Host` guard, strict `Origin` CORS allowlist (removed `*`), cross-site cookie rejection (`403`), and `0700`/`0600` data/profile/download permissions.
- Automatic stale-daemon restart when `buildStamp` changes and no active sessions are running.
- True Retina `2×` browser rendering (`deviceScaleFactor: 2`, JPEG `q=90`) with `Page.startScreencast` dirty-frame trigger and higher-quality desktop frames (`q=85`, `1600px`).
- Open Shadow DOM and same-origin `iframe` element ref discovery, plus automatic download capture (`~/.agent-desk/downloads/<sessionId>/`).
- Non-macOS browser-only fallback hints in `KeychainVault` and `DesktopBackend`.
- Harness integration guide (`docs/HARNESS_INTEGRATION.md`), custom harness embed reference (`examples/custom-harness-embed.html`), and `For AI Agents` README section.
- Security unit test suite (`tests/server-security.test.ts`), `B18` & `B19` benchmarks (`20/20 PASS`), GitHub Actions CI, Dependabot, and OSS community docs/templates.

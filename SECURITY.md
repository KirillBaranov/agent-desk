# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.2.x` | :white_check_mark: Yes |
| `< 0.2.0` | :x: No (upgrade to `0.2.0+` for localhost auth & CORS hardening) |

## Security Model Overview

Agent Desk operates locally on the user's machine and includes the following safeguards:

- **Per-boot authentication:** The Hub Daemon generates a random 256-bit token in `~/.agent-desk/auth-token` (`0600`). Every `/rpc/call`, `/api/*`, SSE stream, and HTML route requires a valid token (`Authorization: Bearer`, `X-Agent-Desk-Token`, `?token=`, or `HttpOnly; SameSite=Lax` cookie). `/health` stays loopback-public and never exposes secrets.
- **Loopback & origin isolation:** Only loopback `Host` headers are accepted (mitigating DNS rebinding). Wildcard CORS (`*`) is forbidden; `Origin` must be loopback or explicitly configured in `AGENT_DESK_ALLOWED_ORIGINS`. Cross-site cookie-only API calls are rejected (`403`).
- **Private local state:** `~/.agent-desk`, `profiles/`, and `downloads/` use mode `0700`; `policies.json`, `credentials.json`, and saved profile JSONs use mode `0600`.
- **No secret leakage to models:** Dev credentials are stored exclusively in macOS Keychain (`agent-desk-dev-vault`) and filled inside the daemon; plaintext passwords and daemon auth tokens are never returned to LLM-visible tool outputs.
- **Protected OS apps:** Password managers (`1Password`, `1Password 7`, `Keychain Access`, `Passwords`, `Bitwarden`, `KeePassXC`) are hard-blocked by default via `deniedApps`.

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Instead, report responsibly via:

1. **GitHub Security Advisories (preferred):**
   https://github.com/KirillBaranov/agent-desk/security/advisories/new
2. **Email:** `kirillBaranovJob@yandex.ru`

Include a clear description, affected version, reproduction steps, and potential impact. You can expect an acknowledgment within **72 hours** and a coordinated fix/disclosure plan once validated.

## Out of Scope

- Local attackers who already have full read/write access to the user's OS account (they can already read `~/.agent-desk/auth-token` and macOS Keychain prompts).
- Intentional user overrides of `AGENT_DESK_ALLOWED_ORIGINS`, `allowedDevOrigins`, or `trustedApps`.

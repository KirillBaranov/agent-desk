#!/usr/bin/env bash
set -euo pipefail

AGENT_DESK_HOME="${AGENT_DESK_HOME:-$HOME/.local/share/agent-desk}"
AGENT_DESK_BIN_DIR="${AGENT_DESK_BIN_DIR:-$HOME/.local/bin}"
AGENT_DESK_REPO="${AGENT_DESK_REPO:-https://github.com/KirillBaranov/agent-desk.git}"
AGENT_DESK_BRANCH="${AGENT_DESK_BRANCH:-main}"

APPLY_HARNESSES=0
HARNESSES_ARG="all"
SKIP_HARNESSES=0
INSTALL_BROWSER=1
SKIP_DESKTOP=0
NON_INTERACTIVE=0

# Colors (disabled when NO_COLOR is set or stdout is not a TTY)
if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  C_BOLD="\033[1m"
  C_BLUE="\033[34m"
  C_GREEN="\033[32m"
  C_YELLOW="\033[33m"
  C_RED="\033[31m"
  C_DIM="\033[2m"
  C_RESET="\033[0m"
else
  C_BOLD="" C_BLUE="" C_GREEN="" C_YELLOW="" C_RED="" C_DIM="" C_RESET=""
fi

info()  { printf "${C_BLUE}==>${C_RESET} ${C_BOLD}%s${C_RESET}\n" "$1"; }
ok()    { printf "${C_GREEN}  ✓${C_RESET} %s\n" "$1"; }
warn()  { printf "${C_YELLOW}  !${C_RESET} %s\n" "$1"; }
err()   { printf "${C_RED}  ✗${C_RESET} %s\n" "$1" >&2; }

print_help() {
  cat <<EOF
Agent Desk installer — Unified Computer Use + Browser MCP Hub

Usage:
  curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/KirillBaranov/agent-desk/main/install.sh | bash -s -- [options]

Options:
  --apply                 Automatically connect detected harnesses (creates .bak backups)
  --harnesses=<list>      Target harnesses: all, none, or comma-separated IDs:
                          antigravity,claude-code,cursor,codex,gemini-cli,windsurf,claude-desktop
  --no-harnesses          Skip harness wiring prompt
  --no-browser            Skip Playwright Chromium installation
  --no-desktop            Skip macOS cua-driver installation prompt
  --yes, -y               Non-interactive mode (accept safe defaults)
  --help, -h              Show this help and exit

Environment overrides:
  AGENT_DESK_HOME         Install directory (default: \$HOME/.local/share/agent-desk)
  AGENT_DESK_BIN_DIR      CLI symlink/shim directory (default: \$HOME/.local/bin)
  AGENT_DESK_REPO         Git repository URL
  AGENT_DESK_BRANCH       Git branch/tag (default: main)

Uninstall:
  agent-desk stop || true
  rm -rf "\$HOME/.local/share/agent-desk" "\$HOME/.local/bin/agent-desk" "\$HOME/.local/bin/agent-desk-mcp" "\$HOME/.local/bin/agent-desk-daemon"
  # Optional: remove saved profiles/policies/token: rm -rf "\$HOME/.agent-desk"
EOF
}

for arg in "$@"; do
  case "$arg" in
    --help|-h)
      print_help
      exit 0
      ;;
    --yes|-y)
      NON_INTERACTIVE=1
      ;;
    --apply)
      APPLY_HARNESSES=1
      ;;
    --harnesses=*)
      HARNESSES_ARG="${arg#*=}"
      if [[ "$HARNESSES_ARG" == "none" ]]; then
        SKIP_HARNESSES=1
      fi
      ;;
    --no-harnesses)
      SKIP_HARNESSES=1
      ;;
    --no-browser)
      INSTALL_BROWSER=0
      ;;
    --no-desktop)
      SKIP_DESKTOP=1
      ;;
    *)
      err "Unknown option: $arg"
      print_help
      exit 1
      ;;
  esac
done

prompt_yes_no() {
  local message="$1"
  local default_ans="${2:-N}"
  if [[ "$NON_INTERACTIVE" -eq 1 || ! -r /dev/tty ]]; then
    return 1
  fi
  local hint="[y/N]"
  [[ "$default_ans" == "Y" ]] && hint="[Y/n]"
  local reply=""
  printf "${C_BOLD}? %s %s ${C_RESET}" "$message" "$hint"
  read -r reply </dev/tty || true
  reply="${reply:-$default_ans}"
  [[ "$reply" =~ ^[Yy]$ ]]
}

printf "\n${C_BOLD}Agent Desk Installer${C_RESET} ${C_DIM}(Unified Computer Use + Browser MCP Hub)${C_RESET}\n\n"

# 1. Prerequisites
info "Checking prerequisites..."
if ! command -v git >/dev/null 2>&1; then
  err "git is required."
  echo "  macOS: xcode-select --install   |   Ubuntu/Debian: sudo apt install git"
  exit 1
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  err "Node.js >= 20 and npm are required."
  echo "  macOS: brew install node        |   Any OS: https://nodejs.org or nvm install 22"
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "$NODE_MAJOR" -lt 20 ]]; then
  err "Node.js >= 20 is required (found $(node -v))."
  echo "  Upgrade with: brew upgrade node   or   nvm install 22 && nvm use 22"
  exit 1
fi
ok "Node.js $(node -v), npm $(npm -v), git ready"

# 2. Clone or update repository
info "Fetching Agent Desk into $AGENT_DESK_HOME..."
mkdir -p "$(dirname "$AGENT_DESK_HOME")"
if [[ -d "$AGENT_DESK_HOME/.git" ]]; then
  git -C "$AGENT_DESK_HOME" fetch --quiet origin "$AGENT_DESK_BRANCH"
  git -C "$AGENT_DESK_HOME" checkout --quiet "$AGENT_DESK_BRANCH"
  git -C "$AGENT_DESK_HOME" pull --ff-only --quiet origin "$AGENT_DESK_BRANCH"
  ok "Updated existing checkout"
else
  if [[ -e "$AGENT_DESK_HOME" && -n "$(ls -A "$AGENT_DESK_HOME" 2>/dev/null || true)" ]]; then
    err "$AGENT_DESK_HOME already exists and is not a git repo. Set AGENT_DESK_HOME to another path."
    exit 1
  fi
  git clone --depth 1 --branch "$AGENT_DESK_BRANCH" "$AGENT_DESK_REPO" "$AGENT_DESK_HOME"
  ok "Cloned $AGENT_DESK_REPO ($AGENT_DESK_BRANCH)"
fi

# 3. Install dependencies & build
info "Installing dependencies and building..."
(
  cd "$AGENT_DESK_HOME"
  if [[ -f package-lock.json ]]; then
    npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund
  else
    npm install --no-audit --no-fund
  fi
  npm run build
)
ok "Build complete"

# 4. Install Playwright Chromium (optional skip)
if [[ "$INSTALL_BROWSER" -eq 1 ]]; then
  info "Ensuring Playwright Chromium is installed..."
  (
    cd "$AGENT_DESK_HOME"
    npx playwright install chromium
  )
  ok "Playwright Chromium ready"
else
  warn "Skipped Playwright Chromium (--no-browser). Run later: cd $AGENT_DESK_HOME && npx playwright install chromium"
fi

# 5. Install CLI wrappers in AGENT_DESK_BIN_DIR
info "Installing CLI launchers into $AGENT_DESK_BIN_DIR..."
mkdir -p "$AGENT_DESK_BIN_DIR"
NODE_BIN="$(command -v node)"
for pair in "agent-desk:dist/cli/index.js" "agent-desk-mcp:dist/mcp/index.js" "agent-desk-daemon:dist/daemon/index.js"; do
  name="${pair%%:*}"
  rel="${pair#*:}"
  target="$AGENT_DESK_BIN_DIR/$name"
  cat >"$target" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$AGENT_DESK_HOME/$rel" "\$@"
EOF
  chmod 0755 "$target"
done
ok "Installed agent-desk, agent-desk-mcp, agent-desk-daemon"

PATH_HINT=0
if [[ ":$PATH:" != *":$AGENT_DESK_BIN_DIR:"* ]]; then
  PATH_HINT=1
  warn "$AGENT_DESK_BIN_DIR is not in your PATH yet."
fi

# 6. macOS desktop driver check (cua-driver)
OS_NAME="$(uname -s)"
if [[ "$OS_NAME" == "Darwin" && "$SKIP_DESKTOP" -eq 0 ]]; then
  info "Checking macOS desktop driver (cua-driver)..."
  if [[ -x "$HOME/.local/bin/cua-driver" ]] || command -v cua-driver >/dev/null 2>&1; then
    ok "cua-driver is already installed"
  else
    warn "cua-driver is not installed (optional; required only for background macOS native app control)."
    if prompt_yes_no "Install cua-driver now via https://cua.ai/driver/install.sh?" "N"; then
      curl -fsSL https://cua.ai/driver/install.sh | bash
      ok "cua-driver installed"
      echo "    Grant macOS permissions when ready: cua-driver permissions grant"
    else
      echo "    You can install it later with: curl -fsSL https://cua.ai/driver/install.sh | bash"
      echo "    Then grant TCC permissions:      cua-driver permissions grant"
    fi
  fi
elif [[ "$OS_NAME" != "Darwin" ]]; then
  ok "Platform $OS_NAME: browser-only mode (desktop driver is macOS-only)"
fi

# 7. Detect & optionally wire harnesses
if [[ "$SKIP_HARNESSES" -eq 0 ]]; then
  info "Detecting installed AI harnesses..."
  echo
  "$NODE_BIN" "$AGENT_DESK_HOME/dist/cli/index.js" setup --harnesses="$HARNESSES_ARG"
  echo

  if [[ "$APPLY_HARNESSES" -eq 1 ]]; then
    info "Connecting Agent Desk to harnesses ($HARNESSES_ARG)..."
    "$NODE_BIN" "$AGENT_DESK_HOME/dist/cli/index.js" setup --apply --harnesses="$HARNESSES_ARG"
  elif [[ "$NON_INTERACTIVE" -eq 0 && -r /dev/tty ]]; then
    if prompt_yes_no "Connect Agent Desk (MCP + agent-desk skill) to the detected harnesses above? (creates .bak backups)" "N"; then
      selected=""
      printf "${C_BOLD}? Which harnesses? (all, or comma-separated: antigravity,claude-code,cursor,codex,gemini-cli,windsurf,claude-desktop) [all] ${C_RESET}"
      read -r selected </dev/tty || true
      selected="${selected:-all}"
      echo
      "$NODE_BIN" "$AGENT_DESK_HOME/dist/cli/index.js" setup --apply --harnesses="$selected"
    else
      echo "    Skipped for now. Connect anytime with: agent-desk setup --apply"
    fi
  else
    echo "    Non-interactive run: skipped harness edits. Run \`agent-desk setup --apply\` to connect."
  fi
fi

# 8. Final doctor check
echo
info "Running doctor..."
"$NODE_BIN" "$AGENT_DESK_HOME/dist/cli/index.js" doctor || true

# 9. Next steps & help
printf "\n${C_GREEN}${C_BOLD}Agent Desk is installed!${C_RESET}\n\n"
printf "Next steps:\n"
printf "  1. Open the live Retina 2× Observer:   ${C_BOLD}agent-desk ui --open${C_RESET}\n"
printf "  2. Check health & permissions anytime:  ${C_BOLD}agent-desk doctor${C_RESET}\n"
printf "  3. Wire MCP + agent-desk skill later:   ${C_BOLD}agent-desk setup --apply${C_RESET}\n"
cat <<EOF
  4. Reload MCP / restart your harness:
     - Antigravity: refresh MCP servers in Plugins / Settings
     - Claude Code / Cursor / Codex / Gemini CLI / Windsurf / Claude Desktop: restart app

Help & docs:
  - README & MCP Tools:   https://github.com/KirillBaranov/agent-desk
  - Harness integration:  https://github.com/KirillBaranov/agent-desk/blob/main/docs/HARNESS_INTEGRATION.md
  - Update later:         re-run the same curl | bash command
  - Uninstall:            agent-desk stop && rm -rf "$AGENT_DESK_HOME" "$AGENT_DESK_BIN_DIR"/agent-desk*
EOF

if [[ "$PATH_HINT" -eq 1 ]]; then
  printf "\n${C_YELLOW}${C_BOLD}PATH reminder:${C_RESET} add this line to ~/.zshrc (or ~/.bashrc) and restart your shell:\n"
  printf '  export PATH="%s:$PATH"\n' "$AGENT_DESK_BIN_DIR"
fi
echo

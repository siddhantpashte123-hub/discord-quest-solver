#!/usr/bin/env bash
# =============================================================================
#  Discord Quest Tracker & Helper CLI — one-command installer
#
#  Usage:
#    curl -fsSL https://raw.githubusercontent.com/siddhantpashte123-hub/discord-quest-solver/main/install.sh | bash
#    curl -fsSL .../install.sh | bash -s -- --demo
#    bash install.sh                 # from a local checkout
#
#  What it does:
#    1. makes sure Node.js 16+ exists (installs Node 20 LTS via the OS package
#       manager if it is missing)
#    2. downloads the CLI with git (tarball fallback when git is unavailable)
#    3. starts the CLI, passing every extra argument through to it
#
#  Installer options (everything else goes to the CLI):
#    --install-dir <path>, --dir <path>   where to install  (default: ~/discord-quest-solver)
#    --repo <url>                         git URL to clone   (default: this project)
#    --branch <name>                      branch or tag       (default: main)
#    --update                             force a git pull / re-download
#    --no-link                            do not create /usr/local/bin/quest-tracker
#    --no-run                             install only, do not start the CLI
#    -h, --help                           show this help
#
#  ⚠️  Automating a Discord user account violates Discord's Terms of Service.
#      Only ever run this with a token you own, ideally on a spare account.
# =============================================================================

set -euo pipefail

REPO_URL="${QUEST_REPO_URL:-https://github.com/siddhantpashte123-hub/discord-quest-solver.git}"
BRANCH="${QUEST_BRANCH:-main}"
INSTALL_DIR="${QUEST_INSTALL_DIR:-$HOME/discord-quest-solver}"

NO_RUN=0
NO_LINK=0
FORCE_UPDATE=0
CLI_ARGS=()

# ---------------------------------------------------------------------------
# Pretty output (stderr only, so `--json` output of the CLI stays clean)
# ---------------------------------------------------------------------------
if [ -t 2 ]; then
  BOLD=$'\033[1m'; DIM=$'\033[90m'; RED=$'\033[31m'; GREEN=$'\033[32m'
  YELLOW=$'\033[33m'; CYAN=$'\033[36m'; RESET=$'\033[0m'
else
  BOLD=''; DIM=''; RED=''; GREEN=''; YELLOW=''; CYAN=''; RESET=''
fi

say()  { printf '%s\n' "$*" >&2; }
info() { printf '%s\n' "${CYAN}  >${RESET} $*" >&2; }
ok()   { printf '%s\n' "${GREEN}  OK${RESET} $*" >&2; }
warn() { printf '%s\n' "${YELLOW}  !${RESET} $*" >&2; }
die()  { printf '%s\n' "${RED}  x${RESET} $*" >&2; exit 1; }

print_help() {
  sed -n '3,29p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' >&2 || cat >&2 <<'EOF'
Discord Quest Tracker & Helper CLI — installer
  --install-dir <path>   where to install (default: ~/discord-quest-solver)
  --branch <name>        branch or tag (default: main)
  --update               force a re-download
  --no-link              skip the /usr/local/bin/quest-tracker symlink
  --no-run               install only
EOF
}

# ---------------------------------------------------------------------------
# 1. Arguments
# ---------------------------------------------------------------------------
while [ "$#" -gt 0 ]; do
  case "$1" in
    --install-dir|--dir)
      [ "$#" -ge 2 ] || die "Missing value for $1"
      INSTALL_DIR="$2"; shift 2 ;;
    --install-dir=*|--dir=*)
      INSTALL_DIR="${1#*=}"; shift ;;
    --repo)
      [ "$#" -ge 2 ] || die "Missing value for --repo"
      REPO_URL="$2"; shift 2 ;;
    --repo=*)
      REPO_URL="${1#*=}"; shift ;;
    --branch)
      [ "$#" -ge 2 ] || die "Missing value for --branch"
      BRANCH="$2"; shift 2 ;;
    --branch=*)
      BRANCH="${1#*=}"; shift ;;
    --no-run)   NO_RUN=1; shift ;;
    --no-link)  NO_LINK=1; shift ;;
    --update)   FORCE_UPDATE=1; shift ;;
    -h|--help)  print_help; exit 0 ;;
    --)         shift; CLI_ARGS+=("$@"); break ;;
    *)          CLI_ARGS+=("$1"); shift ;;
  esac
done

say ""
say "${BOLD}  Discord Quest Tracker & Helper CLI — installer${RESET}"
say "${DIM}  ----------------------------------------------------------------${RESET}"
say "${YELLOW}  ! Automating a Discord account breaks Discord's Terms of Service.${RESET}"
say "${YELLOW}    Use a token you own, ideally on a spare account.${RESET}"
say ""

# ---------------------------------------------------------------------------
# 2. Node.js 16+
# ---------------------------------------------------------------------------
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'process.exit(parseInt(process.versions.node, 10) >= 16 ? 0 : 1)' >/dev/null 2>&1
}

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

install_node() {
  local os
  os="$(uname -s)"

  if [ "$os" = "Darwin" ]; then
    command -v brew >/dev/null 2>&1 || die "Install Homebrew (https://brew.sh) or Node.js 20 from https://nodejs.org, then re-run."
    info "Installing Node.js with Homebrew…"
    brew install node >/dev/null 2>&1 || brew upgrade node >/dev/null 2>&1 || true
    return 0
  fi

  if command -v apt-get >/dev/null 2>&1; then
    info "Installing Node.js 20 LTS with apt (Debian/Ubuntu)…"
    if [ -n "$SUDO" ]; then $SUDO apt-get update -y >/dev/null 2>&1 || true; else apt-get update -y >/dev/null 2>&1 || true; fi
    if command -v curl >/dev/null 2>&1; then
      if [ -n "$SUDO" ]; then
        curl -fsSL https://deb.nodesource.com/setup_20.x | $SUDO -E bash - >/dev/null 2>&1 || true
      else
        curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1 || true
      fi
    fi
    if [ -n "$SUDO" ]; then
      $SUDO apt-get install -y nodejs >/dev/null 2>&1 || $SUDO apt-get install -y nodejs npm >/dev/null 2>&1 || true
    else
      apt-get install -y nodejs >/dev/null 2>&1 || apt-get install -y nodejs npm >/dev/null 2>&1 || true
    fi
    return 0
  fi

  if command -v dnf >/dev/null 2>&1; then
    info "Installing Node.js with dnf…"
    if [ -n "$SUDO" ]; then $SUDO dnf install -y nodejs >/dev/null 2>&1 || true; else dnf install -y nodejs >/dev/null 2>&1 || true; fi
    return 0
  fi

  if command -v yum >/dev/null 2>&1; then
    info "Installing Node.js with yum…"
    if [ -n "$SUDO" ]; then $SUDO yum install -y nodejs >/dev/null 2>&1 || true; else yum install -y nodejs >/dev/null 2>&1 || true; fi
    return 0
  fi

  if command -v pacman >/dev/null 2>&1; then
    info "Installing Node.js with pacman…"
    if [ -n "$SUDO" ]; then $SUDO pacman -Sy --noconfirm nodejs npm >/dev/null 2>&1 || true; else pacman -Sy --noconfirm nodejs npm >/dev/null 2>&1 || true; fi
    return 0
  fi

  if command -v apk >/dev/null 2>&1; then
    info "Installing Node.js with apk…"
    if [ -n "$SUDO" ]; then $SUDO apk add --no-cache nodejs npm >/dev/null 2>&1 || true; else apk add --no-cache nodejs npm >/dev/null 2>&1 || true; fi
    return 0
  fi

  die "No supported package manager found. Install Node.js 20 from https://nodejs.org and re-run this script."
}

if node_ok; then
  ok "Node.js $(node -v) detected"
else
  warn "Node.js 16+ is missing."
  install_node
  if node_ok; then
    ok "Node.js $(node -v) installed"
  else
    die "Could not install Node.js automatically. Get it from https://nodejs.org (20 LTS) and re-run."
  fi
fi

# ---------------------------------------------------------------------------
# 3. Fetch the project
# ---------------------------------------------------------------------------
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd || true)"
fi

fetch_tarball() {
  command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 \
    || die "Need git, curl or wget to download the project. Install git and re-run."

  case "$REPO_URL" in
    *github.com/*) ;;
    *) die "Cannot build a download URL for $REPO_URL — install git and re-run." ;;
  esac

  local slug owner repo tar_url tmp extracted
  slug="${REPO_URL#*github.com/}"
  slug="${slug%.git}"
  slug="${slug%/}"
  owner="${slug%%/*}"
  repo="${slug#*/}"
  tar_url="https://codeload.github.com/${owner}/${repo}/tar.gz/refs/heads/${BRANCH}"

  info "git is unavailable — downloading a tarball instead"
  tmp="$(mktemp -d)"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$tar_url" -o "$tmp/src.tar.gz" || die "Download failed: $tar_url"
  else
    wget -qO "$tmp/src.tar.gz" "$tar_url" || die "Download failed: $tar_url"
  fi

  tar -xzf "$tmp/src.tar.gz" -C "$tmp" || die "Could not unpack the download."
  extracted="$(find "$tmp" -maxdepth 1 -mindepth 1 -type d | head -n 1)"
  [ -n "$extracted" ] || die "Could not unpack the download."

  mkdir -p "$INSTALL_DIR"
  ( cd "$extracted" && tar -cf - . ) | ( cd "$INSTALL_DIR" && tar -xf - )
  rm -rf "$tmp"
}

CLI_PATH=""

if [ "$FORCE_UPDATE" -eq 0 ] && [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/src/quest-tracker-cli.js" ]; then
  CLI_PATH="$SCRIPT_DIR/src/quest-tracker-cli.js"
  ok "Using the local checkout: ${DIM}$SCRIPT_DIR${RESET}"
elif [ -d "$INSTALL_DIR/.git" ] && command -v git >/dev/null 2>&1; then
  info "Updating the existing install in $INSTALL_DIR"
  git -C "$INSTALL_DIR" fetch --depth 1 origin "$BRANCH" >/dev/null 2>&1 || warn "git fetch failed — using local files."
  git -C "$INSTALL_DIR" checkout -q "$BRANCH" >/dev/null 2>&1 || true
  git -C "$INSTALL_DIR" pull --ff-only >/dev/null 2>&1 || warn "Could not fast-forward — using local files."
  CLI_PATH="$INSTALL_DIR/src/quest-tracker-cli.js"
elif command -v git >/dev/null 2>&1; then
  info "Cloning $REPO_URL (branch: $BRANCH)"
  rm -rf "$INSTALL_DIR" 2>/dev/null || true
  if ! git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR" >/dev/null 2>&1; then
    warn "git clone failed — falling back to a tarball download."
    fetch_tarball
  fi
  CLI_PATH="$INSTALL_DIR/src/quest-tracker-cli.js"
else
  fetch_tarball
  CLI_PATH="$INSTALL_DIR/src/quest-tracker-cli.js"
fi

[ -f "$CLI_PATH" ] || die "Install failed: $CLI_PATH was not found."
chmod +x "$CLI_PATH" 2>/dev/null || true
ok "Installed at ${DIM}$CLI_PATH${RESET}"

# ---------------------------------------------------------------------------
# 4. Optional `quest-tracker` command
# ---------------------------------------------------------------------------
if [ "$NO_LINK" -eq 0 ]; then
  TARGET="/usr/local/bin/quest-tracker"
  if [ -w "$(dirname "$TARGET")" ] && ln -sf "$CLI_PATH" "$TARGET" 2>/dev/null; then
    ok "Command available: ${BOLD}quest-tracker${RESET}"
  elif [ -n "$SUDO" ] && sudo -n ln -sf "$CLI_PATH" "$TARGET" 2>/dev/null; then
    ok "Command available: ${BOLD}quest-tracker${RESET}"
  else
    info "Tip: sudo ln -sf \"$CLI_PATH\" $TARGET   (then run: quest-tracker)"
  fi
fi

# ---------------------------------------------------------------------------
# 5. Run it
# ---------------------------------------------------------------------------
say ""
if [ "$NO_RUN" -eq 1 ]; then
  say "${GREEN}  Done.${RESET} Start it with:"
  say "    ${CYAN}node \"$CLI_PATH\"${RESET}"
  say "    ${DIM}or${RESET} ${CYAN}quest-tracker${RESET} ${DIM}(if the symlink was created)${RESET}"
  say ""
  exit 0
fi

run_cli() {
  node "$CLI_PATH" ${CLI_ARGS[@]+"${CLI_ARGS[@]}"}
}

# `curl | bash` leaves bash's stdin at EOF, so the CLI could not prompt for a
# token. Reopen the controlling terminal when one is actually usable.
if [ -t 0 ]; then
  run_cli
  exit $?
elif { : </dev/tty; } 2>/dev/null; then
  run_cli </dev/tty
  exit $?
else
  run_cli
  exit $?
fi

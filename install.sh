#!/usr/bin/env bash
#
# AegisPanel Installer v3.1
# Author: AegisPanel
# Repository: https://github.com/anuragbiswas9733832815-boop/AegisPanel
# Process Manager: PM2
#
# Install locations:
#   Panel : /var/www/aegispanel
#   Wings : /etc/daemon
#
# Usage:
#   sudo bash install.sh              Interactive menu
#   sudo bash install.sh panel        Install Panel only
#   sudo bash install.sh wings        Install Wings (daemon) only
#   sudo bash install.sh both         Install Panel + Wings
#   sudo bash install.sh update-panel Update Panel (pull, npm install, restart)
#   sudo bash install.sh update-wings Update Wings (pull, npm install, restart)
#   sudo bash install.sh update       Update Panel + Wings
#   sudo bash install.sh java         Install Java 25 (default JVM, restarts Wings)
#   sudo bash install.sh restart      Restart Panel / Wings / both
#   sudo bash install.sh status       PM2 status + recent logs
#

set -Eeuo pipefail

# ==========================================
# COLORS
# ==========================================

RED=$'\033[0;31m'
GREEN=$'\033[0;32m'
YELLOW=$'\033[1;33m'
BLUE=$'\033[0;34m'
CYAN=$'\033[0;36m'
BOLD=$'\033[1m'
NC=$'\033[0m'

log()  { echo -e "${GREEN}[OK]${NC} $*"; }
info() { echo -e "${BLUE}[INFO]${NC} $*"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $*"; }
err()  { echo -e "${RED}[ERROR]${NC} $*" >&2; }
title(){ echo -e "\n${BOLD}${CYAN}========== $* ==========${NC}\n"; }

die() {
    err "$*"
    exit 1
}

trap 'err "Installation failed at line $LINENO."' ERR

# ==========================================
# ROOT CHECK
# ==========================================

if [[ $EUID -ne 0 ]]; then
    die "Run installer using: sudo bash install.sh"
fi

# ==========================================
# DEFAULT SETTINGS (env-overridable)
# ==========================================

DEFAULT_PANEL_DIR="${AEGISPANEL_PANEL_DIR:-/var/www/aegispanel}"
DEFAULT_WINGS_DIR="${AEGISPANEL_WINGS_DIR:-/etc/daemon}"
DEFAULT_REPO="${AEGISPANEL_REPO:-https://github.com/anuragbiswas9733832815-boop/AegisPanel}"
DEFAULT_BRANCH="${AEGISPANEL_BRANCH:-main}"

PANEL_PROCESS="aegispanel"
WINGS_PROCESS="aegispanel-wings"

DEFAULT_PANEL_PORT="${AEGISPANEL_PANEL_PORT:-3000}"
DEFAULT_WINGS_PORT="${AEGISPANEL_WINGS_PORT:-8787}"
DEFAULT_WINGS_BIND="0.0.0.0"
DEFAULT_PANEL_URL="http://localhost:${DEFAULT_PANEL_PORT}"
DEFAULT_NODE_ID="1"

# Repository details are shared by both component installs.
REPO_URL="$DEFAULT_REPO"
BRANCH="$DEFAULT_BRANCH"

# ==========================================
# INPUT HELPERS
# ==========================================

ask() {
    local prompt="$1"
    local default="$2"
    local variable="$3"
    local reply=""

    read -rp "$(echo -e "${CYAN}?${NC} ${prompt} [${default}]: ")" reply || true

    printf -v "$variable" '%s' "${reply:-$default}"
}

ask_secret() {
    local reply=""

    while [[ -z "$reply" ]]; do
        read -rsp "$(echo -e "${CYAN}?${NC} Node authentication token (from Panel → Nodes): ")" reply || true
        echo

        [[ -n "$reply" ]] || warn "Token cannot be empty."
    done

    TOKEN="$reply"
}

ask_yn() {
    local reply=""

    read -rp "$(echo -e "${CYAN}?${NC} $1 [Y/n]: ")" reply || true

    reply="${reply:-y}"

    [[ "$reply" =~ ^[Yy]$ ]]
}

valid_dir() {
    local dir="$1"

    [[ "$dir" == /* ]] ||
        die "Installation directory must be absolute: $dir"
}

# ==========================================
# BANNER
# ==========================================

print_banner() {

    clear 2>/dev/null || true

    echo -e "${CYAN}${BOLD}"

    cat <<'EOF'

     _  _____ __   __ _____   ___
    / \|_   _|\ \ / /|  _  | / _ \
   / _ \ | |   \ V / | |_| || | | |
  / ___ \| |    | |  |  _  || |_| |
 /_/   \_\_|    |_|  |_| |_| \___/

          AEGISPANEL
          PM2 INSTALLER v3.0

EOF

    echo -e "${NC}"
}

# ==========================================
# SHARED STEPS
# ==========================================

detect_os() {

    title "Detecting Operating System"

    [[ -f /etc/os-release ]] ||
        die "Cannot detect operating system."

    # shellcheck disable=SC1091
    source /etc/os-release

    info "Operating System: ${PRETTY_NAME:-Unknown}"

    if command -v apt-get >/dev/null 2>&1; then
        PKG_MANAGER="apt"
    elif command -v dnf >/dev/null 2>&1; then
        PKG_MANAGER="dnf"
    elif command -v yum >/dev/null 2>&1; then
        PKG_MANAGER="yum"
    elif command -v pacman >/dev/null 2>&1; then
        PKG_MANAGER="pacman"
    else
        die "Unsupported package manager."
    fi

    log "Package manager: $PKG_MANAGER"
}

# sqlite3 (panel) is a native module: needs a toolchain and Python at npm install time.
install_packages() {

    title "Installing System Dependencies"

    case "$PKG_MANAGER" in

        apt)
            export DEBIAN_FRONTEND=noninteractive

            apt-get update

            apt-get install -y \
                ca-certificates \
                curl \
                wget \
                gnupg \
                lsb-release \
                git \
                build-essential \
                python3 \
                make \
                g++ \
                procps \
                iproute2 \
                util-linux \
                coreutils \
                findutils \
                grep \
                sed \
                gawk \
                tar \
                gzip \
                xz-utils
            ;;

        dnf)
            dnf install -y \
                ca-certificates \
                curl wget \
                gnupg2 \
                gawk \
                git \
                gcc gcc-c++ \
                make python3 \
                procps-ng \
                iproute \
                util-linux \
                coreutils \
                findutils \
                grep sed \
                tar gzip xz
            ;;

        yum)
            yum install -y \
                ca-certificates \
                curl wget \
                gnupg2 \
                gawk \
                git \
                gcc gcc-c++ \
                make python3 \
                procps-ng \
                iproute \
                util-linux \
                coreutils \
                findutils \
                grep sed \
                tar gzip xz
            ;;

        pacman)
            pacman -Sy --noconfirm \
                ca-certificates \
                curl wget \
                gnupg \
                git \
                base-devel \
                python \
                procps-ng \
                iproute2 \
                util-linux \
                coreutils \
                findutils \
                grep sed gawk \
                tar gzip xz
            ;;
    esac

    log "System packages installed."
}

install_nodejs() {

    title "Checking Node.js and npm"

    if command -v node >/dev/null 2>&1 &&
       command -v npm >/dev/null 2>&1; then

        local version
        version="$(node -p 'process.versions.node.split(".")[0]')"

        if (( version >= 18 )); then
            log "Node.js $(node --version) already installed."
            log "npm: $(npm --version)"
            return
        fi
    fi

    info "Installing Node.js 22 LTS..."

    case "$PKG_MANAGER" in

        apt)
            curl -fsSL \
                https://deb.nodesource.com/setup_22.x \
                -o /tmp/aegispanel-node-setup.sh

            bash /tmp/aegispanel-node-setup.sh

            rm -f /tmp/aegispanel-node-setup.sh

            apt-get install -y nodejs
            ;;

        dnf|yum)
            curl -fsSL \
                https://rpm.nodesource.com/setup_22.x \
                -o /tmp/aegispanel-node-setup.sh

            bash /tmp/aegispanel-node-setup.sh

            rm -f /tmp/aegispanel-node-setup.sh

            if [[ "$PKG_MANAGER" == "dnf" ]]; then
                dnf install -y nodejs
            else
                yum install -y nodejs
            fi
            ;;

        pacman)
            pacman -S --noconfirm nodejs npm
            ;;
    esac

    command -v node >/dev/null ||
        die "Node.js installation failed."

    command -v npm >/dev/null ||
        die "npm installation failed."

    local version
    version="$(node -p 'process.versions.node.split(".")[0]')"

    (( version >= 18 )) ||
        die "Node.js 18 or newer is required."

    log "Node.js: $(node --version)"
    log "npm: $(npm --version)"
}

prepare_npm_path() {

    NPM_PREFIX="$(npm config get prefix)"

    export PATH="$NPM_PREFIX/bin:/usr/local/bin:/usr/bin:$PATH"
}

ask_repo() {

    ask "Git repository URL" "$DEFAULT_REPO" REPO_URL
    ask "Git branch" "$DEFAULT_BRANCH" BRANCH

    [[ "$REPO_URL" =~ ^https://github\.com/[^/]+/[^/]+/?$ ]] ||
        die "Invalid GitHub repository URL."

    [[ "$BRANCH" =~ ^[a-zA-Z0-9._/-]+$ ]] ||
        die "Invalid Git branch."
}

# Clone or update the repo into $1. Sets:
#   CLONED_DIR   (the install directory)
clone_into() {

    local target="$1"

    valid_dir "$target"

    mkdir -p "$(dirname "$target")"

    BACKUP=""

    if [[ -d "$target" ]] &&
       [[ -n "$(ls -A "$target" 2>/dev/null || true)" ]]; then

        if [[ ! -d "$target/.git" ]]; then
            die "Directory already contains files but is not a Git repository. Choose another directory or move the existing files."
        fi

        BACKUP="${target}.backup.$(date +%Y%m%d-%H%M%S)"

        info "Creating backup: $BACKUP"

        cp -a "$target" "$BACKUP"

        log "Backup created."
    fi

    mkdir -p "$target"

    title "Cloning AegisPanel Repository → $target"

    if [[ -d "$target/.git" ]]; then

        info "Existing Git repository detected."

        git -C "$target" fetch \
            --depth 1 \
            origin "$BRANCH"

        git -C "$target" checkout -B \
            "$BRANCH" "origin/$BRANCH"

        git -C "$target" reset --hard "origin/$BRANCH"

    else

        git clone \
            --depth 1 \
            --single-branch \
            --branch "$BRANCH" \
            "$REPO_URL" \
            "$target"

    fi

    CLONED_DIR="$target"

    log "Repository ready."
}

# Pull latest code for an already-installed component. Untracked files
# (panel .env / database.db, and wings daemon/config.json since it is no
# longer tracked) are never touched by reset --hard.
git_pull_into() {

    local target="$1"

    [[ -d "$target/.git" ]] ||
        die "$target is not a Git repository. Use the Install option instead."

    title "Pulling Latest ${BRANCH} → $target"

    git -C "$target" fetch \
        --depth 1 \
        origin "$BRANCH"

    git -C "$target" checkout -B \
        "$BRANCH" "origin/$BRANCH"

    git -C "$target" reset --hard "origin/$BRANCH"

    log "Repository updated."
}

# Monorepo detection for the panel component.
resolve_panel_dir() {

    local root="$1"

    if [[ -d "$root/panel" ]] && [[ ! -f "$root/app.js" ]]; then
        echo "$root/panel"
    else
        echo "$root"
    fi
}

# Monorepo detection for the wings component.
resolve_wings_dir() {

    local root="$1"

    if [[ -d "$root/daemon" ]] && [[ ! -f "$root/agent.js" ]]; then
        echo "$root/daemon"
    else
        echo "$root"
    fi
}

install_npm_deps() {

    local dir="$1"

    cd "$dir"

    npm install \
        --omit=dev \
        --no-audit \
        --no-fund

    # Verify production dependencies.
    node <<'NODE'
const fs = require("fs");
const p = JSON.parse(fs.readFileSync("package.json", "utf8"));

for (const name of Object.keys(p.dependencies || {})) {
    try {
        require.resolve(name);
    } catch (error) {
        console.error("Missing dependency:", name);
        process.exitCode = 1;
    }
}
NODE
}

install_pm2() {

    title "Installing PM2 Process Manager"

    npm install pm2@latest -g \
        --no-audit \
        --no-fund

    prepare_npm_path

    command -v pm2 >/dev/null ||
        die "PM2 installation failed."

    log "PM2 version: $(pm2 --version)"
}

# Echoes: online | stopped | not-found
pm2_status_of() {

    pm2 jlist | PROCESS_NAME="$1" node -e '
        let data = "";
        process.stdin.on("data", chunk => data += chunk);
        process.stdin.on("end", () => {
            const processes = JSON.parse(data);
            const proc = processes.find(
                p => p.name === process.env.PROCESS_NAME
            );
            console.log(proc?.pm2_env?.status || "not-found");
        });
    '
}

pm2_verify() {

    local process_name="$1"

    title "Verifying $process_name Process"

    sleep 3

    local status
    status="$(pm2_status_of "$process_name")"

    if [[ "$status" != "online" ]]; then

        err "$process_name failed to start."

        pm2 logs "$process_name" \
            --lines 50 \
            --nostream || true

        die "PM2 process is not online. Check the logs."

    fi

    log "$process_name is online."
}

# Start or restart a PM2 process for an installed component.
pm2_start_or_restart() {

    local process_name="$1"
    local dir="$2"
    local entry="$3"

    local status
    status="$(pm2_status_of "$process_name")"

    if [[ "$status" != "not-found" ]]; then

        info "PM2 process $process_name exists ($status); restarting..."

        pm2 restart "$process_name" --update-env

    else

        info "Starting $process_name..."

        cd "$dir"

        pm2 start "$entry" \
            --name "$process_name" \
            --time

    fi

    pm2 save
}

pm2_startup() {

    title "Configuring Automatic Startup"

    # Generate PM2 startup integration for root.
    # This configures boot-time startup through PM2.

    pm2 startup systemd -u root --hp /root

    # Save process list for reboot recovery.
    pm2 save

    log "PM2 startup configured."
}

# ==========================================
# JAVA 25 INSTALL (Eclipse Temurin LTS)
# ==========================================

# Installs Java 25, makes it the default JVM (update-alternatives +
# /etc/profile.d), and restarts the Wings daemon so it picks up the
# new default. Safe to run standalone or as part of component installs.
install_java25() {

    title "Installing Java 25"

    if java -version 2>&1 | grep -q 'version "25\.'; then

        log "Java 25 already installed: $(java -version 2>&1 | head -n1)"

    else

        case "$PKG_MANAGER" in

            apt)
                export DEBIAN_FRONTEND=noninteractive

                # Adoptium repository for Temurin 25 LTS.
                local codename
                # shellcheck disable=SC1091
                . /etc/os-release
                codename="${VERSION_CODENAME:-"$(lsb_release -cs 2>/dev/null || echo noble)"}"

                apt-get update

                apt-get install -y wget gnupg gawk

                wget -qO - https://packages.adoptium.net/artifactory/api/gpg/key/public \
                    | gpg --dearmor -o /etc/apt/trusted.gpg.d/adoptium.gpg

                echo "deb https://packages.adoptium.net/artifactory/deb $codename main" \
                    > /etc/apt/sources.list.d/adoptium.list

                apt-get update

                apt-get install -y temurin-25-jdk
                ;;

            dnf|yum)
                if [[ "$PKG_MANAGER" == "dnf" ]]; then
                    dnf install -y curl wget gnupg2 gawk rpm
                else
                    yum install -y curl wget gnupg2 gawk rpm
                fi

                curl -fsSL \
                    https://packages.adoptium.net/artifactory/rpm/centos7/adoptium.repo \
                    -o /etc/yum.repos.d/adoptium.repo

                if [[ "$PKG_MANAGER" == "dnf" ]]; then
                    dnf install -y temurin-25-jdk
                else
                    yum install -y temurin-25-jdk
                fi
                ;;

            pacman)
                pacman -Sy --noconfirm jdk25-openjdk
                ;;

        esac

    fi

    # ----------------------------------
    # LOCATE THE JAVA 25 BINARY
    # ----------------------------------

    local java_bin=""

    for candidate in \
        /usr/lib/jvm/temurin-25-jdk-*/bin/java \
        /usr/lib/jvm/java-25-openjdk-*/bin/java \
        /usr/lib/jvm/jdk-25-openjdk/bin/java \
        /usr/lib/jvm/jre-25-openjdk/bin/java \
        /usr/lib/jvm/java-25-openj9*/bin/java; do

        if [[ -x "$candidate" ]]; then
            java_bin="$candidate"
            break
        fi
    done

    # Fallback: ask the package manager for the java 25 location.
    if [[ -z "$java_bin" ]]; then

        if command -v update-alternatives >/dev/null 2>&1; then
            java_bin="$(update-alternatives --list java 2>/dev/null | grep -E '/(25|temurin-25|jdk-25)[^/]*/bin/java$|25[^/]*/bin/java$' | head -n1 || true)"
        fi

        if [[ -z "$java_bin" ]] && command -v java >/dev/null 2>&1; then
            java_bin="$(command -v java)"
        fi

    fi

    [[ -n "$java_bin" ]] ||
        die "Java 25 installation failed: could not locate the java binary."

    # ----------------------------------
    # MAKE JAVA 25 THE DEFAULT JAVA
    # ----------------------------------

    local javac_bin
    javac_bin="${java_bin%/bin/java}/bin/javac"

    local java_home
    java_home="$(dirname "$(dirname "$java_bin")")"

    if command -v update-alternatives >/dev/null 2>&1; then

        update-alternatives --install /usr/bin/java java "$java_bin" 2500 >/dev/null 2>&1 || true
        update-alternatives --set java "$java_bin" >/dev/null 2>&1 || true

        if [[ -x "$javac_bin" ]]; then
            update-alternatives --install /usr/bin/javac javac "$javac_bin" 2500 >/dev/null 2>&1 || true
            update-alternatives --set javac "$javac_bin" >/dev/null 2>&1 || true
        fi

    fi

    # Export for this shell, all new login/interactive shells, and PM2.
    export JAVA_HOME="$java_home"
    export PATH="$java_home/bin:$PATH"

    cat > /etc/profile.d/aegispanel-java25.sh <<EOF
export JAVA_HOME="$java_home"
export PATH="\$JAVA_HOME/bin:\$PATH"
EOF

    chmod 644 /etc/profile.d/aegispanel-java25.sh

    log "Java default: $(java -version 2>&1 | head -n1)"
    log "JAVA_HOME: $java_home"

    # ----------------------------------
    # RESTART WINGS SO IT USES THE NEW JVM
    # ----------------------------------

    if command -v pm2 >/dev/null 2>&1; then

        local wings_status
        wings_status="$(pm2_status_of "$WINGS_PROCESS" 2>/dev/null || echo "not-found")"

        if [[ "$wings_status" == "online" ]]; then

            info "Restarting Wings daemon to pick up Java 25..."

            # --update-env propagates JAVA_HOME/PATH into the restarted process.
            pm2 restart "$WINGS_PROCESS" --update-env

            pm2 save

            log "Wings daemon restarted."

        else

            info "Wings is not running ($wings_status); it will use Java 25 on next start."

        fi

    fi
}

# ==========================================
# PANEL INSTALL
# ==========================================

install_panel() {

    title "Install Panel"

    ask "Panel install directory" "$DEFAULT_PANEL_DIR" PANEL_ROOT
    ask "Panel port" "$DEFAULT_PANEL_PORT" PORT

    valid_dir "$PANEL_ROOT"

    [[ "$PORT" =~ ^[0-9]+$ ]] &&
        (( PORT >= 1 && PORT <= 65535 )) ||
        die "Invalid panel port."

    clone_into "$PANEL_ROOT"

    local panel_dir
    panel_dir="$(resolve_panel_dir "$CLONED_DIR")"

    info "Panel source: $panel_dir"

    [[ -f "$panel_dir/app.js" ]] ||
        die "app.js not found at $panel_dir."

    [[ -f "$panel_dir/package.json" ]] ||
        die "package.json not found at $panel_dir."

    log "Panel files verified."

    # ----------------------------------
    # INSTALL NPM DEPENDENCIES
    # ----------------------------------

    title "Installing Panel Dependencies"

    install_npm_deps "$panel_dir"

    log "npm dependencies installed successfully."

    # ----------------------------------
    # INSTALL JAVA 25
    # ----------------------------------

    install_java25

    # ----------------------------------
    # GENERATE .ENV
    # ----------------------------------

    title "Generating Panel Configuration"

    local env_path="$panel_dir/.env"

    # Keep any existing .env's secret when reinstalling so sessions stay valid.
    local session_secret=""

    if [[ -f "$env_path" ]]; then
        session_secret="$(grep -E '^SESSION_SECRET=' "$env_path" | head -n1 | cut -d= -f2- || true)"
    fi

    if [[ -z "$session_secret" ]]; then
        session_secret="$(node -e 'console.log(require("crypto").randomBytes(48).toString("hex"))')"
        info "Generated a new SESSION_SECRET."
    else
        info "Reusing existing SESSION_SECRET from .env."
    fi

    CONFIG_PORT="$PORT" \
    CONFIG_SECRET="$session_secret" \
    node <<'NODE'
const fs = require("fs");

const env = [
    `PORT=${process.env.CONFIG_PORT}`,
    `NODE_ENV=production`,
    `SESSION_SECRET=${process.env.CONFIG_SECRET}`,
    ``,
    `# Optional: Login with Discord — Admin → Settings → System → Discord works too,`,
    `# and overrides these when saved there.`,
    `# DISCORD_CLIENT_ID=`,
    `# DISCORD_CLIENT_SECRET=`,
    `# PANEL_URL=https://your-panel-domain.com`,
    ``
].join("\n");

fs.writeFileSync(".env", env, { mode: 0o600 });
NODE

    chmod 600 "$env_path"

    log "Configuration generated: $env_path"

    mkdir -p "$panel_dir/logs"

    # ----------------------------------
    # VERIFY PANEL
    # ----------------------------------

    title "Checking Panel Syntax"

    node --check "$panel_dir/app.js"

    log "app.js syntax check passed."

    # ----------------------------------
    # START PANEL USING PM2
    # ----------------------------------

    title "Starting AegisPanel"

    cd "$panel_dir"

    # Remove previous process with the same name.
    pm2 delete "$PANEL_PROCESS" >/dev/null 2>&1 || true

    # Start panel. .env is loaded by app.js (dotenv).
    pm2 start app.js \
        --name "$PANEL_PROCESS" \
        --time

    # Save process list.
    pm2 save

    log "Panel started using PM2."

    pm2_verify "$PANEL_PROCESS"

    PANEL_ROOT_SUMMARY="$panel_dir"
    PANEL_URL_SUMMARY="http://localhost:$PORT"
    PANEL_CONFIG_SUMMARY="$env_path"
}

# ==========================================
# WINGS INSTALL (remote node daemon)
# ==========================================

install_wings() {

    title "Install Wings (Remote Node Daemon)"

    ask "Wings install directory" "$DEFAULT_WINGS_DIR" WINGS_ROOT
    ask "Panel URL" "$DEFAULT_PANEL_URL" PANEL_URL
    ask "Node ID" "$DEFAULT_NODE_ID" NODE_ID
    ask "Wings port" "$DEFAULT_WINGS_PORT" PORT
    ask "Bind host" "$DEFAULT_WINGS_BIND" BIND_HOST

    valid_dir "$WINGS_ROOT"

    [[ "$NODE_ID" =~ ^[0-9]+$ ]] ||
        die "Node ID must be numeric."

    [[ "$PORT" =~ ^[0-9]+$ ]] &&
        (( PORT >= 1 && PORT <= 65535 )) ||
        die "Invalid wings port."

    [[ "$PANEL_URL" =~ ^https?://[^[:space:]]+$ ]] ||
        die "Invalid panel URL."

    ask_secret

    clone_into "$WINGS_ROOT"

    local wings_dir
    wings_dir="$(resolve_wings_dir "$CLONED_DIR")"

    info "Wings source: $wings_dir"

    [[ -f "$wings_dir/agent.js" ]] ||
        die "agent.js not found at $wings_dir."

    [[ -f "$wings_dir/package.json" ]] ||
        die "package.json not found at $wings_dir."

    log "Wings files verified."

    # ----------------------------------
    # INSTALL NPM DEPENDENCIES
    # ----------------------------------

    title "Installing Wings Dependencies"

    install_npm_deps "$wings_dir"

    log "npm dependencies installed successfully."

    mkdir -p "$wings_dir/servers"
    mkdir -p "$wings_dir/logs"

    # ----------------------------------
    # GENERATE CONFIG.JSON
    # ----------------------------------

    title "Generating Wings Configuration"

    local config_path="$wings_dir/config.json"

    cd "$wings_dir"

    CONFIG_PANEL="$PANEL_URL" \
    CONFIG_NODE="$NODE_ID" \
    CONFIG_TOKEN="$TOKEN" \
    CONFIG_PORT="$PORT" \
    CONFIG_BIND="$BIND_HOST" \
    node <<'NODE'
const fs = require("fs");

const config = {
    panelUrl: process.env.CONFIG_PANEL,
    nodeId: Number(process.env.CONFIG_NODE),
    token: process.env.CONFIG_TOKEN,
    port: Number(process.env.CONFIG_PORT),
    bindHost: process.env.CONFIG_BIND
};

fs.writeFileSync(
    "config.json",
    JSON.stringify(config, null, 2) + "\n",
    { mode: 0o600 }
);
NODE

    chmod 600 "$config_path"

    log "Configuration generated: $config_path"

    # ----------------------------------
    # INSTALL JAVA 25
    # ----------------------------------

    install_java25

    # ----------------------------------
    # VERIFY WINGS
    # ----------------------------------

    title "Checking Wings Syntax"

    node --check "$wings_dir/agent.js"

    log "agent.js syntax check passed."

    # ----------------------------------
    # START WINGS USING PM2
    # ----------------------------------

    title "Starting AegisPanel Wings"

    cd "$wings_dir"

    # Remove previous process with the same name.
    pm2 delete "$WINGS_PROCESS" >/dev/null 2>&1 || true

    # Start wings daemon.
    pm2 start agent.js \
        --name "$WINGS_PROCESS" \
        --time

    # Save process list.
    pm2 save

    log "Wings started using PM2."

    pm2_verify "$WINGS_PROCESS"

    WINGS_ROOT_SUMMARY="$wings_dir"
    WINGS_URL_SUMMARY="port $PORT on $BIND_HOST"
    WINGS_CONFIG_SUMMARY="$config_path"
}

# ==========================================
# UPDATE PANEL
# ==========================================

update_panel() {

    title "Update Panel"

    ask "Panel install directory" "$DEFAULT_PANEL_DIR" PANEL_ROOT

    valid_dir "$PANEL_ROOT"

    git_pull_into "$PANEL_ROOT"

    local panel_dir
    panel_dir="$(resolve_panel_dir "$PANEL_ROOT")"

    info "Panel source: $panel_dir"

    # ----------------------------------
    # INSTALL NPM DEPENDENCIES
    # ----------------------------------

    title "Updating Panel Dependencies"

    install_npm_deps "$panel_dir"

    node --check "$panel_dir/app.js"

    # ----------------------------------
    # ENSURE JAVA 25 IS THE DEFAULT JVM
    # ----------------------------------

    install_java25

    # ----------------------------------
    # RESTART PANEL
    # ----------------------------------

    title "Restarting AegisPanel"

    pm2_start_or_restart "$PANEL_PROCESS" "$panel_dir" app.js

    pm2_verify "$PANEL_PROCESS"

    log "Panel updated."
}

# ==========================================
# UPDATE WINGS
# ==========================================

update_wings() {

    title "Update Wings (Remote Node Daemon)"

    ask "Wings install directory" "$DEFAULT_WINGS_DIR" WINGS_ROOT

    valid_dir "$WINGS_ROOT"

    local wings_dir
    wings_dir="$(resolve_wings_dir "$WINGS_ROOT")"

    # Belt-and-braces: snapshot the LIVE wings config before pulling. Wings'
    # node token is the one piece of runtime state a git pull could ever
    # destroy; a lost token strands the node as "offline" until an admin
    # re-issues it in the panel.
    local config_path="$wings_dir/config.json"
    local config_snapshot=""
    if [[ -f "$config_path" ]]; then
        config_snapshot="$(mktemp)"
        cp -a "$config_path" "$config_snapshot"
        info "Snapshot of wings config saved for this update."
    fi

    git_pull_into "$WINGS_ROOT"

    # Re-resolve in case the checkout layout changed.
    wings_dir="$(resolve_wings_dir "$WINGS_ROOT")"
    config_path="$wings_dir/config.json"

    # If the update lost or placeholder-rewrote the live config, restore it.
    # (Cannot happen on current installs where daemon/config.json is
    # untracked, but it rescues checkouts that were installed while the
    # config was still tracked upstream.)
    if [[ -n "$config_snapshot" && -f "$config_snapshot" ]]; then
        local needs_restore=0
        if [[ ! -f "$config_path" ]]; then
            needs_restore=1
        elif grep -qE '"(your-node-token|PASTE_YOUR_NODE_TOKEN_HERE)"' "$config_path" 2>/dev/null; then
            needs_restore=1
        fi
        if (( needs_restore )); then
            cp -a "$config_snapshot" "$config_path"
            chmod 600 "$config_path" || true
            warn "Wings config.json was lost or reverted by the update — the live configuration was restored from the pre-update snapshot."
        fi
        rm -f "$config_snapshot"
    fi

    info "Wings source: $wings_dir"

    # ----------------------------------
    # INSTALL NPM DEPENDENCIES
    # ----------------------------------

    title "Updating Wings Dependencies"

    install_npm_deps "$wings_dir"

    node --check "$wings_dir/agent.js"

    # ----------------------------------
    # ENSURE JAVA 25 IS THE DEFAULT JVM
    # ----------------------------------

    install_java25

    # ----------------------------------
    # RESTART WINGS
    # ----------------------------------

    title "Restarting AegisPanel Wings"

    pm2_start_or_restart "$WINGS_PROCESS" "$wings_dir" agent.js

    pm2_verify "$WINGS_PROCESS"

    log "Wings updated."
}

# ==========================================
# RESTART
# ==========================================

restart_component() {

    local process_name="$1"
    local label="$2"

    local status
    status="$(pm2_status_of "$process_name" 2>/dev/null || echo "not-found")"

    if [[ "$status" == "not-found" ]]; then

        warn "$label is not installed under PM2 (process $process_name not found); skipping."

        return

    fi

    pm2 restart "$process_name" --update-env

    pm2 save

    log "$label restarted."
}

restart_menu() {

    title "Restart Components"

    echo "  1) Panel"
    echo "  2) Wings"
    echo "  3) Panel + Wings"
    echo

    ask "Select an option" "3" option

    case "$option" in
        1) restart_component "$PANEL_PROCESS" "Panel" ;;
        2) restart_component "$WINGS_PROCESS" "Wings" ;;
        3)
            restart_component "$PANEL_PROCESS" "Panel"
            restart_component "$WINGS_PROCESS" "Wings"
            ;;
        *) die "Invalid option: $option" ;;
    esac
}

# ==========================================
# STATUS / LOGS
# ==========================================

show_status() {

    title "AegisPanel Status"

    if ! command -v pm2 >/dev/null 2>&1; then
        warn "PM2 is not installed."
        return
    fi

    pm2 status

    echo

    for pair in "$PANEL_PROCESS:Panel" "$WINGS_PROCESS:Wings"; do
        local process_name="${pair%%:*}"
        local label="${pair##*:}"

        local status
        status="$(pm2_status_of "$process_name" 2>/dev/null || echo "not-found")"

        if [[ "$status" != "not-found" ]]; then
            echo -e "${BOLD}----- Last 15 log lines: $label ($process_name) [$status] -----${NC}"
            pm2 logs "$process_name" --lines 15 --nostream || true
            echo
        else
            info "$label ($process_name): not installed"
        fi
    done
}

# ==========================================
# MAIN
# ==========================================

print_banner

MODE="${1:-}"

if [[ -z "$MODE" ]]; then

    info "Welcome to AegisPanel Installer!"
    echo
    echo "  1)  Install Panel          → ${DEFAULT_PANEL_DIR}"
    echo "  2)  Install Wings          → ${DEFAULT_WINGS_DIR}"
    echo "  3)  Install Panel + Wings"
    echo "  4)  Update Panel"
    echo "  5)  Update Wings"
    echo "  6)  Update Panel + Wings"
    echo "  7)  Install Java 25 (default JVM, restarts Wings)"
    echo "  8)  Restart Panel / Wings"
    echo "  9)  Status & recent logs"
    echo "  10) Exit"
    echo

    ask "Select an option" "1" option

    case "$option" in
        1)  MODE="panel" ;;
        2)  MODE="wings" ;;
        3)  MODE="both" ;;
        4)  MODE="update-panel" ;;
        5)  MODE="update-wings" ;;
        6)  MODE="update" ;;
        7)  MODE="java" ;;
        8)  MODE="restart" ;;
        9)  MODE="status" ;;
        10) die "Installation cancelled." ;;
        *)  die "Invalid option: $option" ;;
    esac
fi

case "$MODE" in
    panel|wings|both|update-panel|update-wings|update|java|restart|status)
        ;;
    *)
        die "Usage: sudo bash install.sh [panel|wings|both|update-panel|update-wings|update|java|restart|status]"
        ;;
esac

# Which modes need git + repo prompts?
case "$MODE" in
    panel|wings|both|update-panel|update-wings|update)
        NEEDS_REPO=1
        ;;
    *)
        NEEDS_REPO=0
        ;;
esac

# Which modes need OS packages + Node.js + PM2?
case "$MODE" in
    panel|wings|both|update-panel|update-wings|update)
        NEEDS_FULL_SETUP=1
        ;;
    *)
        NEEDS_FULL_SETUP=0
        ;;
esac

detect_os

if (( NEEDS_FULL_SETUP )); then
    install_packages
    install_nodejs
    prepare_npm_path
    ask_repo
    install_pm2
fi

# Java 25 install / restart need PM2 but not the full package setup.
case "$MODE" in
    java|restart)
        if ! command -v pm2 >/dev/null 2>&1; then
            warn "PM2 is not installed yet."
            [[ "$MODE" == "java" ]] || die "Install Panel or Wings first."
            info "PM2 will be installed now (needed to restart Wings)."
            # minimal: just install pm2 globally
            if command -v npm >/dev/null 2>&1; then
                install_pm2
            else
                die "npm is not available. Install Node.js first."
            fi
        fi
        ;;
esac

PANEL_URL_SUMMARY=""
WINGS_URL_SUMMARY=""

case "$MODE" in
    panel)        install_panel ;;
    wings)        install_wings ;;
    both)         install_panel; install_wings ;;
    update-panel) update_panel ;;
    update-wings) update_wings ;;
    update)       update_panel; update_wings ;;
    java)         install_java25 ;;
    restart)      restart_menu ;;
    status)       show_status ;;
esac

# PM2 boot persistence: only relevant when we installed/updated services.
case "$MODE" in
    panel|wings|both|update-panel|update-wings|update)
        pm2_startup
        ;;
esac

# ==========================================
# INSTALLATION SUMMARY
# ==========================================

if [[ "$MODE" == "status" ]]; then
    echo
    info "Done."
    exit 0
fi

if [[ "$MODE" == "restart" ]]; then
    echo
    log "Restart complete."
    exit 0
fi

if [[ "$MODE" == "java" ]]; then
    echo
    title "JAVA 25 READY"
    echo "JAVA_HOME : ${JAVA_HOME:-unknown}"
    echo "java      : $(java -version 2>&1 | head -n1)"
    echo
    exit 0
fi

title "AEGISPANEL INSTALLATION COMPLETE"

cat <<EOF

       AEGISPANEL

--------------------------------------------

Mode                   : $MODE
Repository             : $REPO_URL
Branch                 : $BRANCH

Node.js                : $(node --version 2>/dev/null || echo "not installed")
npm                    : $(npm --version 2>/dev/null || echo "not installed")
PM2                    : $(pm2 --version 2>/dev/null || echo "not installed")
Java                   : $(java -version 2>&1 | head -n1 || echo "not installed")
EOF

if [[ "$MODE" == "panel" || "$MODE" == "both" || "$MODE" == "update-panel" || "$MODE" == "update" ]]; then
# Resolve the repo-level version file (repo root; parent of panel/ in the monorepo layout)
panel_root_for_version="${PANEL_ROOT_SUMMARY:-$DEFAULT_PANEL_DIR}"
panel_version_file="$panel_root_for_version/version"
[[ -f "$panel_version_file" ]] || panel_version_file="$panel_root_for_version/../version"
PANEL_VERSION_SUMMARY="$(tr -d '[:space:]' < "$panel_version_file" 2>/dev/null || echo "unknown")"

cat <<EOF

PANEL

Process Name           : $PANEL_PROCESS
Panel Version          : ${PANEL_VERSION_SUMMARY:-unknown}
Panel URL              : ${PANEL_URL_SUMMARY:-see install output}
Install Directory      : ${PANEL_ROOT_SUMMARY:-$DEFAULT_PANEL_DIR}
Configuration          : ${PANEL_CONFIG_SUMMARY:-${DEFAULT_PANEL_DIR}/.env}

PM2 COMMANDS

Start:   pm2 start $PANEL_PROCESS
Stop:    pm2 stop $PANEL_PROCESS
Restart: pm2 restart $PANEL_PROCESS
Logs:    pm2 logs $PANEL_PROCESS
EOF
fi

if [[ "$MODE" == "wings" || "$MODE" == "both" || "$MODE" == "update-wings" || "$MODE" == "update" ]]; then
cat <<EOF

WINGS (remote node daemon)

Process Name           : $WINGS_PROCESS
Listening              : ${WINGS_URL_SUMMARY:-see install output}
Install Directory      : ${WINGS_ROOT_SUMMARY:-$DEFAULT_WINGS_DIR}
Configuration          : ${WINGS_CONFIG_SUMMARY:-${DEFAULT_WINGS_DIR}/config.json}

PM2 COMMANDS

Start:   pm2 start $WINGS_PROCESS
Stop:    pm2 stop $WINGS_PROCESS
Restart: pm2 restart $WINGS_PROCESS
Logs:    pm2 logs $WINGS_PROCESS
EOF
fi

cat <<EOF

--------------------------------------------

IMPORTANT:
EOF

if [[ "$MODE" == "panel" || "$MODE" == "both" ]]; then
cat <<EOF
Panel: the default admin login is admin / admin123.
       Change the admin password immediately after logging in.
EOF
fi

if [[ "$MODE" == "wings" || "$MODE" == "both" ]]; then
cat <<EOF
Wings: requires a node token from Panel → Nodes (create a node,
       copy its token into the prompt). Set the node's port and
       ensure the panel can reach this machine on that port.
EOF
fi

echo
log "AegisPanel installation complete!"

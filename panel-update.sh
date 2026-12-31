#!/usr/bin/env bash
#
# AegisPanel — in-panel updater ("Update Now" worker)
#
# Spawned detached by the panel (POST /api/admin/update-now). Performs the
# same steps as `install.sh update-panel`, but designed to survive the PM2
# restart it triggers. Never interactive; never asks questions.
#
#   git fetch --depth 1 origin <branch>
#   git checkout -B <branch> origin/<branch>
#   git reset --hard origin/<branch>
#   npm install --omit=dev --no-audit --no-fund      (in panel dir)
#   node --check app.js                              (syntax gate)
#   pm2 restart <pm2-name> --update-env
#
# Result is written to <repo-root>/.aegispanel-update-status.json (machine
# readable; read by the panel and shown on the admin dashboard) and a human
# log goes to the panel's logs/update.log (via the spawner's redirection).
#
# Safety rules:
#   - Any failure BEFORE pm2 restart reverts the checkout to the exact SHA
#     that was checked out before the update. The running panel is never
#     asked to restart onto broken code.
#   - A lock directory serialises concurrent attempts (stale after 10 min).
#   - .env / config.json / database.db are untracked, so git reset --hard
#     never touches them.
#
# Usage: bash panel-update.sh <repo-root>
# Env overrides: AEGISPANEL_BRANCH (default main), PANEL_PM2_NAME (default aegispanel),
#                PANEL_UPDATE_PM2  (pm2 binary, default pm2 — used by the test harness)
#
set -uo pipefail   # intentionally no -e: every failure path writes a status file

REPO_ROOT="${1:-}"
BRANCH="${AEGISPANEL_BRANCH:-main}"
PM2_NAME="${PANEL_PM2_NAME:-aegispanel}"
PM2_CMD="${PANEL_UPDATE_PM2:-pm2}"
LOCK_DIR="$REPO_ROOT/.aegispanel-update.lock"
STATUS_FILE="$REPO_ROOT/.aegispanel-update-status.json"

log() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

write_status() { # $1=result $2=stage $3=from-version $4=to-version $5=message
    local tmp="$STATUS_FILE.tmp"
    printf '{\n  "result": "%s",\n  "stage": "%s",\n  "fromVersion": "%s",\n  "toVersion": "%s",\n  "finishedAt": "%s",\n  "message": "%s"\n}\n' \
        "$1" "$2" "${3:-unknown}" "${4:-unknown}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${5:-}" \
        > "$tmp" 2>/dev/null && mv "$tmp" "$STATUS_FILE" 2>/dev/null || true
}

PREV_SHA=""
PREV_VERSION="unknown"

die_stage() { # $1=stage $2=message
    local stage="$1" msg="$2"
    log "FAILED at stage=$stage: $msg"
    if [[ -n "$PREV_SHA" ]]; then
        log "Reverting checkout to $PREV_SHA"
        git -C "$REPO_ROOT" reset --hard "$PREV_SHA" >/dev/null 2>&1 || true
    fi
    write_status "failed" "$stage" "$PREV_VERSION" "$PREV_VERSION" "$msg"
    exit 1
}

[[ -n "$REPO_ROOT" ]] || { echo "panel-update.sh: repo root argument required" >&2; exit 2; }
[[ -d "$REPO_ROOT/.git" ]] || { echo "panel-update.sh: $REPO_ROOT is not a git repository" >&2; exit 2; }
cd "$REPO_ROOT" || exit 2

PREV_VERSION="$(tr -d '[:space:]' < "$REPO_ROOT/version" 2>/dev/null || echo unknown)"
PANEL_DIR="$REPO_ROOT/panel"
[[ -f "$PANEL_DIR/app.js" ]] || PANEL_DIR="$REPO_ROOT"

# --- lock (atomic mkdir; breaks stale locks older than 10 minutes) ---
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    if [[ -d "$LOCK_DIR" ]] && \
       [[ $(( $(date +%s) - $(stat -c %Y "$LOCK_DIR" 2>/dev/null || echo 0) )) -gt 600 ]]; then
        log "Breaking stale update lock (>10 min old)."
        rm -rf "$LOCK_DIR"
        mkdir "$LOCK_DIR" || { log "Another update is already in progress; exiting."; exit 0; }
    else
        log "Another update is already in progress; exiting."
        exit 0
    fi
fi
printf '%s\n' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
trap 'rm -rf "$LOCK_DIR"' EXIT

PREV_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null)" || die_stage preflight "not a git repository"

log "Updating $REPO_ROOT (branch: $BRANCH, pm2 process: $PM2_NAME)"
log "From: ${PREV_VERSION} (${PREV_SHA:0:8})"

# --- 1) git pull ---
git -C "$REPO_ROOT" fetch --depth 1 origin "$BRANCH" || die_stage fetch "git fetch failed (network or deploy key issue?)"
git -C "$REPO_ROOT" checkout -B "$BRANCH" "origin/$BRANCH" || die_stage checkout "git checkout failed"
git -C "$REPO_ROOT" reset --hard "origin/$BRANCH" || die_stage reset "git reset --hard failed"
NEW_VERSION="$(tr -d '[:space:]' < "$REPO_ROOT/version" 2>/dev/null || echo unknown)"
NEW_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
log "Code now at ${NEW_VERSION} (${NEW_SHA:0:8})"

# --- 2) dependencies ---
cd "$PANEL_DIR" || die_stage panel-dir "panel directory not found inside repository"
if ! npm install --omit=dev --no-audit --no-fund; then
    die_stage npm-install "npm install failed — panel left on previous version"
fi

# --- 3) syntax gate: never restart onto broken code ---
if ! node --check app.js; then
    die_stage node-check "app.js failed syntax check after update — reverted to ${PREV_VERSION}"
fi

# --- 4) restart ---
log "Verified OK. Restarting pm2 process: $PM2_NAME"
if ! "$PM2_CMD" restart "$PM2_NAME" --update-env; then
    die_stage pm2-restart "pm2 restart failed — run 'pm2 logs $PM2_NAME' and 'sudo bash install.sh update'"
fi

write_status "success" "pm2-restart" "$PREV_VERSION" "$NEW_VERSION" "Panel updated and restarted."
log "Update complete: ${PREV_VERSION} -> ${NEW_VERSION}"
exit 0

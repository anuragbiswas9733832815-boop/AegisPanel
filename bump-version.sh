#!/usr/bin/env bash
#
# AegisPanel version bumper
#
# Bumps the panel version in every place it is stored and keeps them
# consistent:
#
#   version                repo-root file the update checker polls
#                            (https://raw.githubusercontent.com/.../main/version)
#   panel/package.json     "version" field + the "vX.Y.Z" tag in "description"
#   panel/app.js           PANEL_VERSION / NODE_PANEL_VERSION default
#
# Usage:
#   bash bump-version.sh              # patch bump (1.0.1 -> 1.0.2)
#   bash bump-version.sh minor        # minor bump (1.0.2 -> 1.1.0)
#   bash bump-version.sh major        # major bump (1.1.0 -> 2.0.0)
#   bash bump-version.sh 1.4.0        # explicit version
#
# After running: commit, open a PR, merge to main. Once merged, panels
# will see "update available" (the version file is served from main),
# and `sudo bash install.sh update` will pull and restart them.
#
set -Eeuo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

RED=$'\033[0;31m'; GREEN=$'\033[0;32m'; YELLOW=$'\033[1;33m'; NC=$'\033[0m'
die()  { echo -e "${RED}[ERROR]${NC} $*" >&2; exit 1; }
ok()   { echo -e "${GREEN}[OK]${NC} $*"; }
info() { echo -e "${YELLOW}[INFO]${NC} $*"; }

VERSION_FILE="version"
PACKAGE_JSON="panel/package.json"
APP_JS="panel/app.js"

[[ -f "$VERSION_FILE" ]] || die "$VERSION_FILE not found. Run from the repository root."
[[ -f "$PACKAGE_JSON" ]] || die "$PACKAGE_JSON not found."
[[ -f "$APP_JS" ]]      || die "$APP_JS not found."

CURRENT="$(tr -d '[:space:]' < "$VERSION_FILE")"

[[ "$CURRENT" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
    die "Current version '$CURRENT' in $VERSION_FILE is not valid semver (X.Y.Z)."

ARG="${1:-patch}"

if [[ "$ARG" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    NEXT="$ARG"
else
    IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT"
    case "$ARG" in
        patch) NEXT="${MAJOR}.${MINOR}.$((PATCH + 1))" ;;
        minor) NEXT="${MAJOR}.$((MINOR + 1)).0" ;;
        major) NEXT="$((MAJOR + 1)).0.0" ;;
        *) die "Unknown bump type '$ARG'. Use: patch | minor | major | X.Y.Z" ;;
    esac
fi

info "Bumping version: $CURRENT -> $NEXT"

# 1) Repo-root version file (the update checker reads this one)
printf '%s\n' "$NEXT" > "$VERSION_FILE"
ok "$VERSION_FILE -> $NEXT"

# 2) panel/package.json: "version" field and the vX.Y.Z in "description"
NEXT="$NEXT" node <<'NODE'
const fs = require("fs");
const next = process.env.NEXT;
const pkgPath = "panel/package.json";
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
pkg.version = next;
if (pkg.description) {
    pkg.description = pkg.description.replace(/v\d+\.\d+\.\d+/g, `v${next}`);
}
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
NODE

ok "$PACKAGE_JSON version -> $NEXT"

# 3) panel/app.js: default PANEL_VERSION constant
#    const panel_version = process.env.PANEL_VERSION || '1.0.1';
#    (literal string replacement — never use the shell for this one)
CURRENT="$CURRENT" NEXT="$NEXT" python3 - <<'PYEOF'
import os
p = "panel/app.js"
old = "const panel_version = process.env.PANEL_VERSION || '%s';" % os.environ["CURRENT"]
new = "const panel_version = process.env.PANEL_VERSION || '%s';" % os.environ["NEXT"]
src = open(p).read()
count = src.count(old)
assert count == 1, f"expected exactly one occurrence of {old!r}, found {count}"
open(p, "w").write(src.replace(old, new, 1))
PYEOF
ok "$APP_JS default -> ${NEXT}"

echo
echo "Done. Next steps:"
echo "  git diff"
echo "  git add version panel/package.json panel/app.js"
echo "  git commit -m \"Bump panel version to v${NEXT}\""
echo "  # open a PR, merge to main — panels will then see the update"

#!/usr/bin/env bash
set -euo pipefail

# Bump RTL Studio version in package.json, build VSIX, commit, and push to GitHub.
# Usage:
#   bash scripts/bump.sh               # patch bump (e.g. 0.8.4 -> 0.8.5)
#   bash scripts/bump.sh --minor       # minor bump (e.g. 0.8.4 -> 0.9.0)
#   bash scripts/bump.sh --major       # major bump (e.g. 0.8.4 -> 1.0.0)
#   bash scripts/bump.sh 0.9.0         # set explicit version
#   bash scripts/bump.sh --install     # also install the new .vsix into local VS Code

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

MODE="patch"
EXPLICIT_VER=""
DO_INSTALL=0

for arg in "$@"; do
  case "$arg" in
    --patch) MODE="patch" ;;
    --minor) MODE="minor" ;;
    --major) MODE="major" ;;
    --install) DO_INSTALL=1 ;;
    -h|--help)
      echo "Usage: $0 [--patch|--minor|--major|<version>] [--install]"
      exit 0
      ;;
    *)
      EXPLICIT_VER="$arg"
      ;;
  esac
done

NEW_VER="$(python3 - "$MODE" "$EXPLICIT_VER" <<'PY'
import json, sys
from pathlib import Path

mode, explicit = sys.argv[1], sys.argv[2]
p = Path("package.json")
pkg = json.loads(p.read_text(encoding="utf-8"))
old = pkg["version"]

if explicit:
    new = explicit.lstrip("v")
else:
    parts = [int(x) for x in old.split(".")[:3]]
    while len(parts) < 3:
        parts.append(0)
    if mode == "major":
        parts = [parts[0] + 1, 0, 0]
    elif mode == "minor":
        parts = [parts[0], parts[1] + 1, 0]
    else:
        parts[2] += 1
    new = ".".join(str(x) for x in parts)

pkg["version"] = new
p.write_text(json.dumps(pkg, indent=2) + "\n", encoding="utf-8")
print(new)
PY
)"

echo "[RTL Studio] Version bumped to ${NEW_VER}"
python3 build_vsix.py

git add package.json
git commit -m "Bump version to ${NEW_VER}"
git push

if [ "$DO_INSTALL" -eq 1 ]; then
  CODE_BIN=""
  if command -v code >/dev/null 2>&1; then
    CODE_BIN="$(command -v code)"
  elif [ -x "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" ]; then
    CODE_BIN="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
  elif [ -x "$HOME/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" ]; then
    CODE_BIN="$HOME/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
  fi

  if [ -z "$CODE_BIN" ]; then
    echo "[RTLStudio] ERROR: VS Code CLI ('code') not found on PATH or in /Applications/Visual Studio Code.app." >&2
    echo "[RTLStudio] Install manually in VS Code: Cmd+Shift+P -> 'Extensions: Install from VSIX...' -> ${REPO_ROOT}/rtl-studio-${NEW_VER}.vsix" >&2
    exit 1
  fi

  echo "[RTLStudio] Installing rtl-studio-${NEW_VER}.vsix using ${CODE_BIN}..."
  "$CODE_BIN" --install-extension "${REPO_ROOT}/rtl-studio-${NEW_VER}.vsix" --force
  echo "[RTLStudio] Installed extension version:"
  "$CODE_BIN" --list-extensions --show-versions | grep -i "rtl-studio" || true
  echo "[RTLStudio] IMPORTANT: Reload VS Code (Cmd+Shift+P -> 'Developer: Reload Window') to load v${NEW_VER}."
fi

echo "[RTLStudio] Released v${NEW_VER} (GitHub Actions will attach rtl-studio-${NEW_VER}.vsix to Release v${NEW_VER})."

#!/usr/bin/env bash
set -euo pipefail

# Automated installer for RTL Studio dependencies (OSS CAD Suite: yosys, slang, dot, ghdl + Verible).
# Usage: ./scripts/install-deps.sh [install_dir] [--with-vaporview] [--skip-verible] [--force]
# Defaults to installing into $HOME/rtlstudio (creating $HOME/rtlstudio/oss-cad-suite/ and $HOME/rtlstudio/verible/).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${HOME}"
WITH_VAPORVIEW=0
SKIP_VERIBLE=0
FORCE=0

for arg in "$@"; do
  case "$arg" in
    --with-vaporview) WITH_VAPORVIEW=1 ;;
    --skip-verible) SKIP_VERIBLE=1 ;;
    --force) FORCE=1 ;;
    -h|--help)
      echo "Usage: $0 [install_dir] [--with-vaporview] [--skip-verible] [--force]"
      exit 0
      ;;
    *)
      INSTALL_DIR="$arg"
      ;;
  esac
done

# Expand leading ~ if passed literally
case "$INSTALL_DIR" in
  "~") INSTALL_DIR="${HOME}" ;;
  "~/"*) INSTALL_DIR="${HOME}/${INSTALL_DIR#~/}" ;;
esac

# Normalize all tools under a common rtlstudio/ root folder (without double-nesting)
INSTALL_DIR="${INSTALL_DIR%/}"
if [ -z "$INSTALL_DIR" ]; then INSTALL_DIR="/"; fi
BASE_LOWER="$(basename "$INSTALL_DIR" | tr '[:upper:]' '[:lower:]')"
if [ "$BASE_LOWER" != "rtlstudio" ]; then
  INSTALL_DIR="${INSTALL_DIR}/rtlstudio"
fi

check_writable_dir() {
  local target="$1"
  local probe_dir="$target"
  while [ ! -e "$probe_dir" ] && [ "$probe_dir" != "/" ] && [ "$probe_dir" != "." ]; do
    probe_dir="$(dirname "$probe_dir")"
  done
  if [ ! -d "$probe_dir" ] || [ ! -w "$probe_dir" ]; then
    echo "[RTL Studio] WARNING: No write permission to installation folder '${target}' (checked '${probe_dir}'). Please choose a writable folder or fix directory permissions." >&2
    exit 1
  fi
  local probe_file="${probe_dir}/.rtl_studio_write_probe_$$"
  if ! ( : > "$probe_file" ) 2>/dev/null; then
    echo "[RTL Studio] WARNING: No write permission to installation folder '${target}' (cannot create files in '${probe_dir}'). Please choose a writable folder or fix directory permissions." >&2
    exit 1
  fi
  rm -f "$probe_file" 2>/dev/null || true
}

check_writable_dir "$INSTALL_DIR"

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Darwin) OS_TAG="darwin" ;;
  Linux)  OS_TAG="linux" ;;
  *)
    echo "Error: Unsupported OS '$OS_RAW'. Use scripts/install-deps.ps1 on Windows." >&2
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  arm64|aarch64) ARCH_TAG="arm64" ;;
  x86_64|amd64)  ARCH_TAG="x64" ;;
  *)
    echo "Error: Unsupported architecture '$ARCH_RAW'." >&2
    exit 1
    ;;
esac

SUITE_DIR="${INSTALL_DIR}/oss-cad-suite"
YOSYS_BIN="${SUITE_DIR}/bin/yosys"
GHDL_BIN="${SUITE_DIR}/bin/ghdl"
GHDL_PREFIX_DIR="${SUITE_DIR}/lib/ghdl"

verify_ghdl() {
  local ghdl_cmd=""
  if [ -x "$GHDL_BIN" ] && "$GHDL_BIN" --version >/dev/null 2>&1; then
    ghdl_cmd="$GHDL_BIN"
  elif command -v ghdl >/dev/null 2>&1; then
    ghdl_cmd="$(command -v ghdl)"
  fi

  if [ -z "$ghdl_cmd" ]; then
    echo "[RTL Studio] GHDL not found in OSS CAD Suite; attempting package-manager install for VHDL support..."
    if [ "$OS_TAG" = "darwin" ] && command -v brew >/dev/null 2>&1; then
      brew install ghdl || true
    elif [ "$OS_TAG" = "linux" ] && command -v apt-get >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
      apt-get update -qq && apt-get install -y ghdl || true
    fi
    if command -v ghdl >/dev/null 2>&1; then
      ghdl_cmd="$(command -v ghdl)"
    fi
  fi

  if [ -n "$ghdl_cmd" ]; then
    echo "[RTL Studio] GHDL (VHDL lint & schematics): $($ghdl_cmd --version | head -n 1)"
    if [ -d "$GHDL_PREFIX_DIR" ]; then
      if GHDL_PREFIX="$GHDL_PREFIX_DIR" "$YOSYS_BIN" -m ghdl -p "help ghdl" >/dev/null 2>&1; then
        echo "[RTL Studio] Verified Yosys GHDL plugin (yosys -m ghdl) for VHDL schematics."
      fi
    fi
    echo "RTL_STUDIO_GHDL_PATH=${ghdl_cmd}"
  else
    echo "[RTL Studio] Warning: GHDL was not found. Install GHDL (e.g. 'brew install ghdl' or 'sudo apt install ghdl') for VHDL linting and schematics." >&2
  fi
}

install_verible_if_enabled() {
  if [ "$SKIP_VERIBLE" -eq 1 ]; then
    return 0
  fi
  local verible_script="${SCRIPT_DIR}/install-verible.sh"
  if [ ! -f "$verible_script" ]; then
    echo "[RTL Studio] Warning: Verible installer script not found at ${verible_script}." >&2
    return 0
  fi
  echo "[RTL Studio] Installing Verible (SystemVerilog formatter & style linter) into ${INSTALL_DIR}/verible..."
  local v_args=("$INSTALL_DIR")
  if [ "$FORCE" -eq 1 ]; then
    v_args+=(--force)
  fi
  bash "$verible_script" "${v_args[@]}"
}

# Check if already installed in target directory (verifies yosys and ghdl)
if [ "$FORCE" -eq 0 ] && [ -x "$YOSYS_BIN" ] && "$YOSYS_BIN" -V >/dev/null 2>&1; then
  echo "[RTL Studio] OSS CAD Suite is already installed at ${SUITE_DIR}"
  "$YOSYS_BIN" -V
  verify_ghdl
  install_verible_if_enabled
  echo "RTL_STUDIO_YOSYS_PATH=${YOSYS_BIN}"
  exit 0
fi

ASSET_PREFIX="oss-cad-suite-${OS_TAG}-${ARCH_TAG}-"
LATEST_PAGE_URL="https://github.com/YosysHQ/oss-cad-suite-build/releases/latest"
API_URL="https://api.github.com/repos/YosysHQ/oss-cad-suite-build/releases/latest"

download_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fL -A "RTL-Studio-Installer" --retry 3 --retry-delay 2 "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --user-agent="RTL-Studio-Installer" -O "$dest" "$url"
  elif command -v python3 >/dev/null 2>&1; then
    python3 - "$url" "$dest" <<'PYEOF'
import sys, urllib.request
req = urllib.request.Request(sys.argv[1], headers={"User-Agent": "RTL-Studio-Installer"})
with urllib.request.urlopen(req) as r, open(sys.argv[2], "wb") as f:
    while True:
        chunk = r.read(1024 * 256)
        if not chunk:
            break
        f.write(chunk)
PYEOF
  else
    echo "Error: Neither curl, wget, nor python3 is installed." >&2
    return 1
  fi
}

resolve_download_url() {
  local final_url=""
  local tag=""
  local compact_date=""

  # 1. Preferred: resolve /releases/latest redirect (avoids GitHub API 60/hr rate limit)
  if command -v curl >/dev/null 2>&1; then
    final_url="$(curl -fsSLI -A "RTL-Studio-Installer" -o /dev/null -w '%{url_effective}' "$LATEST_PAGE_URL" 2>/dev/null || true)"
  elif command -v python3 >/dev/null 2>&1; then
    final_url="$(python3 - "$LATEST_PAGE_URL" <<'PYEOF' 2>/dev/null || true
import sys, urllib.request
req = urllib.request.Request(sys.argv[1], headers={"User-Agent": "RTL-Studio-Installer"})
with urllib.request.urlopen(req) as r:
    print(r.geturl())
PYEOF
)"
  fi

  if [ -n "$final_url" ]; then
    tag="${final_url##*/}"
    if [[ "$tag" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
      compact_date="${tag//-/}"
      echo "https://github.com/YosysHQ/oss-cad-suite-build/releases/download/${tag}/${ASSET_PREFIX}${compact_date}.tgz"
      return 0
    fi
  fi

  # 2. Fallback: GitHub Releases API
  local tmp_json
  tmp_json="$(mktemp)"
  if download_file "$API_URL" "$tmp_json" 2>/dev/null; then
    if command -v python3 >/dev/null 2>&1; then
      python3 - "$tmp_json" "$ASSET_PREFIX" <<'PYEOF'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
prefix = sys.argv[2]
for asset in data.get("assets", []):
    name = asset.get("name", "")
    if name.startswith(prefix) and name.endswith(".tgz"):
        print(asset.get("browser_download_url", ""))
        break
PYEOF
    else
      grep -oE "https://[^\"]+${ASSET_PREFIX}[^\"]+\\.tgz" "$tmp_json" | head -n 1 || true
    fi
  fi
  rm -f "$tmp_json"
}

echo "[RTL Studio] Detecting latest OSS CAD Suite release for ${OS_TAG}-${ARCH_TAG}..."
DOWNLOAD_URL="$(resolve_download_url)"

if [ -z "$DOWNLOAD_URL" ]; then
  echo "Error: Could not resolve OSS CAD Suite download URL for ${OS_TAG}-${ARCH_TAG}." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
ARCHIVE_PATH="${TMP_DIR}/oss-cad-suite.tgz"

echo "[RTL Studio] Downloading ${DOWNLOAD_URL}..."
download_file "$DOWNLOAD_URL" "$ARCHIVE_PATH"

mkdir -p "$INSTALL_DIR"
rm -rf "$SUITE_DIR"

echo "[RTL Studio] Extracting to ${SUITE_DIR}..."
tar -xzf "$ARCHIVE_PATH" -C "$INSTALL_DIR"

if [ ! -x "$YOSYS_BIN" ]; then
  echo "Error: Extraction succeeded but ${YOSYS_BIN} was not found." >&2
  exit 1
fi

if [ "$OS_TAG" = "darwin" ] && command -v xattr >/dev/null 2>&1; then
  echo "[RTL Studio] Clearing macOS Gatekeeper quarantine attributes..."
  xattr -dr com.apple.quarantine "$SUITE_DIR" 2>/dev/null || true
fi

if [ "$WITH_VAPORVIEW" -eq 1 ] && command -v code >/dev/null 2>&1; then
  echo "[RTL Studio] Installing VaporView VS Code extension (lramseyer.vaporview)..."
  code --install-extension lramseyer.vaporview || true
fi

echo "[RTL Studio] Verifying installed toolchain (yosys, slang, dot, ghdl):"
"$YOSYS_BIN" -V
verify_ghdl
install_verible_if_enabled
echo "RTL_STUDIO_YOSYS_PATH=${YOSYS_BIN}"

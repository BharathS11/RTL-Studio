#!/usr/bin/env bash
set -euo pipefail

# Automated installer for GHDL (VHDL analysis/simulation) — standalone, pinned release.
#
# Usage: ./scripts/install-ghdl.sh [install_dir] [--ghdl-version <ver>] [--force]
#
# The GHDL version is PINNED below so a release can be tested before all users
# download it. Override with --ghdl-version <ver> (or GHDL_VERSION env var).
# Keep this version in sync with scripts/install-ghdl.ps1.

GHDL_VERSION="${GHDL_VERSION:-6.1.0}"

INSTALL_DIR="${HOME}"
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --ghdl-version)
      GHDL_VERSION="$2"; shift 2 ;;
    --ghdl-version=*)
      GHDL_VERSION="${1#*=}"; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help)
      echo "Usage: $0 [install_dir] [--ghdl-version <ver>] [--force]"
      exit 0
      ;;
    *)
      INSTALL_DIR="$1"; shift ;;
  esac
done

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

TARGET_DIR="${INSTALL_DIR}/ghdl"
GHDL_BIN="${TARGET_DIR}/bin/ghdl"

step() { echo "[RTL Studio] $*"; }

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Darwin) OS_TAG="darwin" ;;
  Linux)  OS_TAG="linux" ;;
  *)
    echo "Error: Unsupported OS '$OS_RAW'. Use scripts/install-ghdl.ps1 on Windows." >&2
    exit 1
    ;;
esac

# Resolve the pinned GHDL release asset for this platform. Prebuilt binaries
# exist for Linux x86_64 (mcode) and macOS arm64 (llvm). macOS x86_64 has no
# official release asset — fall back to Homebrew.
ASSET_NAME=""
if [ "$OS_TAG" = "linux" ] && [ "$ARCH_RAW" = "x86_64" ]; then
  ASSET_NAME="ghdl-mcode-${GHDL_VERSION}-ubuntu24.04-x86_64.tar.gz"
elif [ "$OS_TAG" = "darwin" ] && { [ "$ARCH_RAW" = "arm64" ] || [ "$ARCH_RAW" = "aarch64" ]; }; then
  # Prefer the older macOS 15 build; it runs on newer macOS versions too.
  MACOS_VER="$(sw_vers -productVersion 2>/dev/null | cut -d. -f1 || true)"
  if [ -n "$MACOS_VER" ] && [ "$MACOS_VER" -ge 26 ] 2>/dev/null; then
    ASSET_NAME="ghdl-llvm-${GHDL_VERSION}-macos26-aarch64.tar.gz"
  else
    ASSET_NAME="ghdl-llvm-${GHDL_VERSION}-macos15-aarch64.tar.gz"
  fi
fi

DOWNLOAD_URL=""
if [ -n "$ASSET_NAME" ]; then
  DOWNLOAD_URL="https://github.com/ghdl/ghdl/releases/download/v${GHDL_VERSION}/${ASSET_NAME}"
fi

# If a runnable ghdl is already installed (or on PATH), report it and exit.
if [ "$FORCE" -eq 0 ]; then
  if [ -x "$GHDL_BIN" ] && "$GHDL_BIN" --version >/dev/null 2>&1; then
    step "GHDL ${GHDL_VERSION} is already installed at ${TARGET_DIR}"
    "$GHDL_BIN" --version | head -n 1
    echo "RTL_STUDIO_GHDL_PATH=${GHDL_BIN}"
    exit 0
  fi
  if command -v ghdl >/dev/null 2>&1; then
    step "GHDL is already available on PATH; reusing it (pinned install skipped)."
    ghdl_path="$(command -v ghdl)"
    ghdl --version | head -n 1
    echo "RTL_STUDIO_GHDL_PATH=${ghdl_path}"
    exit 0
  fi
fi

download_file() {
  local url="$1" dest="$2"
  if command -v curl >/dev/null 2>&1; then
    # -C - resumes a partial download instead of restarting from zero.
    curl -fL -A "RTL-Studio-Installer" --retry 5 --retry-delay 3 --connect-timeout 30 -C - "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --user-agent="RTL-Studio-Installer" -O "$dest" "$url"
  else
    echo "Error: Neither curl nor wget is installed; cannot download GHDL." >&2
    return 1
  fi
  if [ ! -s "$dest" ]; then
    echo "Error: The downloaded archive $dest is empty." >&2
    return 1
  fi
}

# Fall back to the system package manager when no pinned binary exists for the
# platform (e.g. macOS x86_64) or the binary fails to run.
package_manager_fallback() {
  local reason="$1"
  step "$reason Falling back to the system package manager (version is NOT pinned)."
  if command -v brew >/dev/null 2>&1; then
    brew install ghdl || true
  elif command -v apt-get >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
    apt-get update -qq && apt-get install -y ghdl || true
  elif command -v dnf >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
    dnf install -y ghdl || true
  fi
  if command -v ghdl >/dev/null 2>&1; then
    local ghdl_path
    ghdl_path="$(command -v ghdl)"
    step "GHDL installed via package manager: $("$ghdl_path" --version | head -n 1)"
    echo "RTL_STUDIO_GHDL_PATH=${ghdl_path}"
    exit 0
  fi
  echo "Error: Could not install GHDL (no pinned binary for this platform and no package manager)." >&2
  exit 1
}

if [ -z "$DOWNLOAD_URL" ]; then
  package_manager_fallback "No pinned GHDL ${GHDL_VERSION} release asset exists for ${OS_TAG}-${ARCH_RAW}."
fi

step "Installing GHDL ${GHDL_VERSION} (${OS_TAG}-${ARCH_RAW})..."

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
ARCHIVE_PATH="${TMP_DIR}/ghdl.tar.gz"

step "Downloading ${DOWNLOAD_URL}..."
if ! download_file "$DOWNLOAD_URL" "$ARCHIVE_PATH"; then
  package_manager_fallback "Download of the pinned GHDL release failed."
fi

step "Extracting GHDL..."
mkdir -p "$INSTALL_DIR"
rm -rf "$TARGET_DIR"

# Extract into a staging dir and move the inner directory into place. The
# tarball contains a single top-level directory (ghdl-<variant>-<ver>-<os>-<arch>).
STAGING="${TMP_DIR}/extract"
mkdir -p "$STAGING"
tar -xzf "$ARCHIVE_PATH" -C "$STAGING"

EXTRACTED_ROOT=""
if [ -x "${STAGING}/bin/ghdl" ]; then
  EXTRACTED_ROOT="$STAGING"
else
  INNER="$(find "$STAGING" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -n "$INNER" ] && [ -x "${INNER}/bin/ghdl" ]; then
    EXTRACTED_ROOT="$INNER"
  fi
fi

if [ -z "$EXTRACTED_ROOT" ]; then
  echo "Error: Could not locate bin/ghdl inside the extracted archive." >&2
  exit 1
fi

rm -rf "$TARGET_DIR"
mv "$EXTRACTED_ROOT" "$TARGET_DIR"

if [ "$OS_TAG" = "darwin" ] && command -v xattr >/dev/null 2>&1; then
  step "Clearing macOS Gatekeeper quarantine attributes..."
  xattr -dr com.apple.quarantine "$TARGET_DIR" 2>/dev/null || true
fi

if ! "$GHDL_BIN" --version >/dev/null 2>&1; then
  package_manager_fallback "GHDL ${GHDL_VERSION} was installed but does not run on this machine."
fi

step "GHDL installed and verified:"
"$GHDL_BIN" --version | head -n 1
echo "RTL_STUDIO_GHDL_PATH=${GHDL_BIN}"
#!/usr/bin/env bash
set -euo pipefail

# Automated installer for Verible (SystemVerilog/Verilog formatter & style linter)
# — standalone, pinned release from chipsalliance/verible.
#
# Usage: ./scripts/install-verible.sh [install_dir] [--verible-version <ver>] [--force]
#
# The Verible version is PINNED below so a release can be tested before all users
# download it. Override with --verible-version <ver> (or VERIBLE_VERSION env var).
# Keep this version in sync with scripts/install-verible.ps1.

VERIBLE_VERSION="${VERIBLE_VERSION:-v0.0-4318-g18044dc8}"

INSTALL_DIR="${HOME}"
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --verible-version)
      VERIBLE_VERSION="$2"; shift 2 ;;
    --verible-version=*)
      VERIBLE_VERSION="${1#*=}"; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help)
      echo "Usage: $0 [install_dir] [--verible-version <ver>] [--force]"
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

TARGET_DIR="${INSTALL_DIR}/verible"
FORMAT_BIN="${TARGET_DIR}/bin/verible-verilog-format"
LINT_BIN="${TARGET_DIR}/bin/verible-verilog-lint"

step() { echo "[RTL Studio] $*"; }

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Darwin) OS_TAG="darwin" ;;
  Linux)  OS_TAG="linux" ;;
  *)
    echo "Error: Unsupported OS '$OS_RAW'. Use scripts/install-verible.ps1 on Windows." >&2
    exit 1
    ;;
esac

# Resolve the pinned Verible release asset for this platform.
# Official prebuilt tarballs exist for macOS, Linux x86_64, and Linux arm64.
ASSET_NAME=""
if [ "$OS_TAG" = "darwin" ]; then
  ASSET_NAME="verible-${VERIBLE_VERSION}-macOS.tar.gz"
elif [ "$OS_TAG" = "linux" ]; then
  case "$ARCH_RAW" in
    x86_64|amd64)  ASSET_NAME="verible-${VERIBLE_VERSION}-linux-static-x86_64.tar.gz" ;;
    arm64|aarch64) ASSET_NAME="verible-${VERIBLE_VERSION}-linux-static-arm64.tar.gz" ;;
  esac
fi

if [ -z "$ASSET_NAME" ]; then
  echo "Error: No pinned Verible ${VERIBLE_VERSION} release asset exists for ${OS_TAG}-${ARCH_RAW}." >&2
  exit 1
fi

DOWNLOAD_URL="https://github.com/chipsalliance/verible/releases/download/${VERIBLE_VERSION}/${ASSET_NAME}"

# If a runnable verible-verilog-format is already installed (or on PATH), report it and exit.
if [ "$FORCE" -eq 0 ]; then
  if [ -x "$FORMAT_BIN" ] && "$FORMAT_BIN" --version >/dev/null 2>&1; then
    step "Verible ${VERIBLE_VERSION} is already installed at ${TARGET_DIR}"
    "$FORMAT_BIN" --version | head -n 1
    echo "RTL_STUDIO_VERIBLE_FORMAT_PATH=${FORMAT_BIN}"
    if [ -x "$LINT_BIN" ]; then
      echo "RTL_STUDIO_VERIBLE_LINT_PATH=${LINT_BIN}"
    fi
    exit 0
  fi
  if command -v verible-verilog-format >/dev/null 2>&1; then
    step "Verible is already available on PATH; reusing it (pinned install skipped)."
    fmt_path="$(command -v verible-verilog-format)"
    "$fmt_path" --version | head -n 1
    echo "RTL_STUDIO_VERIBLE_FORMAT_PATH=${fmt_path}"
    if command -v verible-verilog-lint >/dev/null 2>&1; then
      echo "RTL_STUDIO_VERIBLE_LINT_PATH=$(command -v verible-verilog-lint)"
    fi
    exit 0
  fi
fi

download_file() {
  local url="$1" dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fL -A "RTL-Studio-Installer" --retry 5 --retry-delay 3 --connect-timeout 30 -C - "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --user-agent="RTL-Studio-Installer" -O "$dest" "$url"
  else
    echo "Error: Neither curl nor wget is installed; cannot download Verible." >&2
    return 1
  fi
  if [ ! -s "$dest" ]; then
    echo "Error: The downloaded archive $dest is empty." >&2
    return 1
  fi
}

step "Installing Verible ${VERIBLE_VERSION} (${OS_TAG}-${ARCH_RAW})..."

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
ARCHIVE_PATH="${TMP_DIR}/${ASSET_NAME}"

step "Downloading ${DOWNLOAD_URL}..."
download_file "$DOWNLOAD_URL" "$ARCHIVE_PATH"

step "Extracting Verible..."
mkdir -p "$INSTALL_DIR"
rm -rf "$TARGET_DIR"

STAGING="${TMP_DIR}/extract"
mkdir -p "$STAGING"
tar -xzf "$ARCHIVE_PATH" -C "$STAGING"

EXTRACTED_ROOT=""
if [ -x "${STAGING}/bin/verible-verilog-format" ]; then
  EXTRACTED_ROOT="$STAGING"
else
  INNER="$(find "$STAGING" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -n "$INNER" ] && [ -x "${INNER}/bin/verible-verilog-format" ]; then
    EXTRACTED_ROOT="$INNER"
  elif [ -n "$INNER" ] && [ -x "${INNER}/verible-verilog-format" ]; then
    mkdir -p "${TARGET_DIR}/bin"
    mv "${INNER}"/* "${TARGET_DIR}/bin/"
    EXTRACTED_ROOT=""
  fi
fi

if [ -n "$EXTRACTED_ROOT" ]; then
  rm -rf "$TARGET_DIR"
  mv "$EXTRACTED_ROOT" "$TARGET_DIR"
fi

if [ ! -x "$FORMAT_BIN" ]; then
  echo "Error: Could not locate bin/verible-verilog-format inside the extracted archive." >&2
  exit 1
fi

if [ "$OS_TAG" = "darwin" ] && command -v xattr >/dev/null 2>&1; then
  step "Clearing macOS Gatekeeper quarantine attributes..."
  xattr -dr com.apple.quarantine "$TARGET_DIR" 2>/dev/null || true
fi

if ! "$FORMAT_BIN" --version >/dev/null 2>&1; then
  echo "Error: Verible ${VERIBLE_VERSION} was installed at ${TARGET_DIR} but does not run on this machine." >&2
  exit 1
fi

step "Verible installed and verified:"
"$FORMAT_BIN" --version | head -n 1
echo "RTL_STUDIO_VERIBLE_FORMAT_PATH=${FORMAT_BIN}"
if [ -x "$LINT_BIN" ]; then
  echo "RTL_STUDIO_VERIBLE_LINT_PATH=${LINT_BIN}"
fi

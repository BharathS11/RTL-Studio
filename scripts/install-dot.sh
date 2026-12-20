#!/usr/bin/env bash
set -euo pipefail

# Automated installer for Graphviz `dot` (schematic layout) — pinned release.
#
# Usage: ./scripts/install-dot.sh [install_dir] [--graphviz-version <ver>] [--force]
#
# The Graphviz version is PINNED below so a release can be tested before all
# users download it. Override with --graphviz-version <ver> (or
# GRAPHVIZ_VERSION env var). Keep this version in sync with scripts/install-dot.ps1.

GRAPHVIZ_VERSION="${GRAPHVIZ_VERSION:-16.1.2}"

INSTALL_DIR="${HOME}"
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --graphviz-version)
      GRAPHVIZ_VERSION="$2"; shift 2 ;;
    --graphviz-version=*)
      GRAPHVIZ_VERSION="${1#*=}"; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help)
      echo "Usage: $0 [install_dir] [--graphviz-version <ver>] [--force]"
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

TARGET_DIR="${INSTALL_DIR}/graphviz"
DOT_BIN="${TARGET_DIR}/bin/dot"

step() { echo "[RTL Studio] $*"; }

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Darwin|Linux) ;;
  CYGWIN*|MINGW*|MSYS*)
    echo "Error: Use scripts/install-dot.ps1 on Windows." >&2
    exit 1
    ;;
  *)
    echo "Error: Unsupported OS '$OS_RAW'." >&2
    exit 1
    ;;
esac

# If a runnable dot is already installed (or on PATH), report it and exit.
if [ "$FORCE" -eq 0 ]; then
  if [ -x "$DOT_BIN" ] && "$DOT_BIN" -V >/dev/null 2>&1; then
    step "Graphviz ${GRAPHVIZ_VERSION} is already installed at ${TARGET_DIR}"
    "$DOT_BIN" -V | head -n 1
    echo "RTL_STUDIO_DOT_PATH=${DOT_BIN}"
    exit 0
  fi
  if command -v dot >/dev/null 2>&1; then
    step "Graphviz is already available on PATH; reusing it (pinned install skipped)."
    dot_path="$(command -v dot)"
    dot -V 2>&1 | head -n 1
    echo "RTL_STUDIO_DOT_PATH=${dot_path}"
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
    echo "Error: Neither curl nor wget is installed; cannot download Graphviz." >&2
    return 1
  fi
  if [ ! -s "$dest" ]; then
    echo "Error: The downloaded archive $dest is empty." >&2
    return 1
  fi
}

# Graphviz publishes prebuilt binaries for Windows only. On macOS/Linux the
# pinned version is installed from the pinned source tarball (built with the
# system toolchain); when build tooling is unavailable, fall back to the system
# package manager (version is NOT pinned).
SOURCE_URL="https://gitlab.com/api/v4/projects/4207231/packages/generic/graphviz-releases/${GRAPHVIZ_VERSION}/graphviz-${GRAPHVIZ_VERSION}.tar.gz"

package_manager_fallback() {
  local reason="$1"
  step "$reason Falling back to the system package manager (version is NOT pinned)."
  if command -v brew >/dev/null 2>&1; then
    brew install graphviz || true
  elif command -v apt-get >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
    apt-get update -qq && apt-get install -y graphviz || true
  elif command -v dnf >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
    dnf install -y graphviz || true
  elif command -v pacman >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
    pacman -Sy --noconfirm graphviz || true
  fi
  if command -v dot >/dev/null 2>&1; then
    local dot_path
    dot_path="$(command -v dot)"
    step "Graphviz installed via package manager: $(dot -V 2>&1 | head -n 1)"
    echo "RTL_STUDIO_DOT_PATH=${dot_path}"
    exit 0
  fi
  echo "Error: Could not install Graphviz (build failed and no package manager available)." >&2
  exit 1
}

step "Installing Graphviz ${GRAPHVIZ_VERSION} from the pinned source release..."

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
ARCHIVE_PATH="${TMP_DIR}/graphviz.tar.gz"

step "Downloading ${SOURCE_URL}..."
if ! download_file "$SOURCE_URL" "$ARCHIVE_PATH"; then
  package_manager_fallback "Download of the pinned Graphviz release failed."
fi

if ! command -v cc >/dev/null 2>&1 || ! command -v make >/dev/null 2>&1; then
  package_manager_fallback "A C toolchain (cc/make) is not available to build Graphviz from source."
fi

step "Extracting and building Graphviz (this can take several minutes)..."
mkdir -p "$INSTALL_DIR"
rm -rf "$TARGET_DIR"

BUILD_DIR="${TMP_DIR}/build"
mkdir -p "$BUILD_DIR"
tar -xzf "$ARCHIVE_PATH" -C "$BUILD_DIR"

SRC_DIR="$BUILD_DIR"
if [ ! -f "${SRC_DIR}/configure" ]; then
  INNER="$(find "$BUILD_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -n "$INNER" ] && [ -f "${INNER}/configure" ]; then
    SRC_DIR="$INNER"
  else
    echo "Error: Could not locate the Graphviz build system in the archive." >&2
    exit 1
  fi
fi

# Build a relocatable tree under <install_dir>/graphviz. Only the core layout
# tools (dot, neato, circo, fdp, sfdp) are required; optional plugins are skipped.
if ! ( cd "$SRC_DIR" && ./configure --prefix="$TARGET_DIR" --disable-swig --disable-ltdl >/dev/null && make -j"$(nproc 2>/dev/null || echo 2)" >/dev/null && make install >/dev/null ); then
  package_manager_fallback "Building Graphviz ${GRAPHVIZ_VERSION} from source failed."
fi

if [ ! -x "$DOT_BIN" ] || ! "$DOT_BIN" -V >/dev/null 2>&1; then
  package_manager_fallback "Graphviz ${GRAPHVIZ_VERSION} was built but dot does not run on this machine."
fi

step "Graphviz installed and verified:"
"$DOT_BIN" -V 2>&1 | head -n 1
echo "RTL_STUDIO_DOT_PATH=${DOT_BIN}"
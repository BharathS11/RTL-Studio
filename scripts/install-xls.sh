#!/usr/bin/env bash
set -euo pipefail

# RTLStudio installer for Google XLS (DSLX) toolchain.
# - Linux x86_64: downloads the official prebuilt tarball from google/xls GitHub Releases.
# - macOS (arm64 / x86_64): Google XLS does not publish macOS tarballs on GitHub Releases,
#   so this script builds the core XLS binaries from source using Bazel (auto-installing
#   bazelisk via Homebrew if needed).
#
# Usage: bash install-xls.sh [install_dir] [--force]

export PATH="/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}"

INSTALL_DIR="${HOME}"
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --xls-version) shift 2 ;;
    -h|--help)
      echo "Usage: $0 [install_dir] [--force]"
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

INSTALL_DIR="${INSTALL_DIR%/}"
if [ -z "$INSTALL_DIR" ]; then INSTALL_DIR="/"; fi
BASE_LOWER="$(basename "$INSTALL_DIR" | tr '[:upper:]' '[:lower:]')"
if [ "$BASE_LOWER" = "xls" ]; then
  TARGET_DIR="${INSTALL_DIR}"
elif [ "$BASE_LOWER" = "rtlstudio" ]; then
  TARGET_DIR="${INSTALL_DIR}/xls"
else
  TARGET_DIR="${INSTALL_DIR}/rtlstudio/xls"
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

check_writable_dir "$TARGET_DIR"

step() { echo "[RTL Studio] $*"; }
fail() { echo "[RTL Studio] Error: $*" >&2; exit 1; }

OS="$(uname -s)"
ARCH="$(uname -m)"

step "Installing Google XLS (DSLX) toolchain into: ${TARGET_DIR} (${OS}/${ARCH})"
mkdir -p "${TARGET_DIR}"

# ---------------------------------------------------------------------------
# Path 1: Prebuilt release tarball from google/xls (Linux x86_64)
# ---------------------------------------------------------------------------
ASSET_PATTERN=""
if [ "${OS}" = "Linux" ] && [ "${ARCH}" = "x86_64" ]; then
  ASSET_PATTERN="linux-x64.tar.gz"
elif [ "${OS}" = "Linux" ] && { [ "${ARCH}" = "aarch64" ] || [ "${ARCH}" = "arm64" ]; }; then
  ASSET_PATTERN="linux-arm64.tar.gz"
elif [ "${OS}" = "Darwin" ] && [ "${ARCH}" = "arm64" ]; then
  ASSET_PATTERN="darwin-arm64.tar.gz"
elif [ "${OS}" = "Darwin" ] && [ "${ARCH}" = "x86_64" ]; then
  ASSET_PATTERN="darwin-x64.tar.gz"
fi

DOWNLOAD_URL=""
if [ -n "${ASSET_PATTERN}" ]; then
  step "Checking google/xls GitHub Releases for prebuilt ${ASSET_PATTERN}..."
  # Resolve latest tag via redirect first (avoids GitHub REST API 60 req/hr rate limit)
  LATEST_TAG="$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/google/xls/releases/latest 2>/dev/null | sed -n 's#.*/tag/##p' || true)"
  if [ -n "${LATEST_TAG}" ]; then
    CAND_URL="https://github.com/google/xls/releases/download/${LATEST_TAG}/xls-${LATEST_TAG}-${ASSET_PATTERN}"
    if curl -fsSLI "${CAND_URL}" >/dev/null 2>&1; then
      DOWNLOAD_URL="${CAND_URL}"
    fi
  fi

  # Fallback to GitHub API asset search
  if [ -z "${DOWNLOAD_URL}" ]; then
    LATEST_JSON="$(curl -fsSL https://api.github.com/repos/google/xls/releases/latest 2>/dev/null || true)"
    if [ -n "${LATEST_JSON}" ] && command -v python3 >/dev/null 2>&1; then
      DOWNLOAD_URL="$(printf '%s' "${LATEST_JSON}" | python3 -c "
import sys, json
data = json.load(sys.stdin)
pat = '${ASSET_PATTERN}'
for a in data.get('assets', []):
    name = a.get('name', '')
    if pat in name:
        print(a.get('browser_download_url', ''))
        break
" 2>/dev/null || true)"
    fi
  fi
fi

if [ -n "${DOWNLOAD_URL}" ]; then
  TMP_TAR="${TARGET_DIR}/xls-release.tar.gz"
  step "Downloading ${DOWNLOAD_URL}..."
  curl -fL --retry 3 -C - -o "${TMP_TAR}" "${DOWNLOAD_URL}"

  step "Extracting XLS binaries..."
  tar -xzf "${TMP_TAR}" -C "${TARGET_DIR}" --strip-components=1
  rm -f "${TMP_TAR}"

  if [ "${OS}" = "Darwin" ]; then
    xattr -dr com.apple.quarantine "${TARGET_DIR}" 2>/dev/null || true
  fi
  chmod +x "${TARGET_DIR}"/*_main "${TARGET_DIR}"/dslx_* 2>/dev/null || true

  if [ -x "${TARGET_DIR}/codegen_main" ]; then
    step "Verified codegen_main: $("${TARGET_DIR}/codegen_main" --version 2>&1 | head -n 1 || echo ok)"
  fi
  echo "RTL_STUDIO_XLS_PATH=${TARGET_DIR}"
  step "Google XLS installation complete."
  exit 0
fi

# ---------------------------------------------------------------------------
# Path 2: Build from source with Bazel (macOS / Linux arm64)
# ---------------------------------------------------------------------------
step "No prebuilt ${ASSET_PATTERN} tarball is published by google/xls (official releases are Linux x86_64 only)."
step "Falling back to building Google XLS core binaries from source with Bazel..."

if ! command -v git >/dev/null 2>&1; then
  fail "git is required to build Google XLS from source."
fi

BAZEL_BIN="$(command -v bazelisk 2>/dev/null || command -v bazel 2>/dev/null || true)"
if [ -z "${BAZEL_BIN}" ]; then
  if [ "${OS}" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    step "Installing bazelisk via Homebrew (brew install bazelisk)..."
    brew install bazelisk
    BAZEL_BIN="$(command -v bazelisk 2>/dev/null || command -v bazel 2>/dev/null || true)"
  fi
fi

if [ -z "${BAZEL_BIN}" ]; then
  fail "bazelisk/bazel is required to build Google XLS on ${OS}/${ARCH}. Install with 'brew install bazelisk' (macOS) or see https://bazel.build/install, then re-run Install Google XLS (DSLX)."
fi

SRC_DIR="${TARGET_DIR}/src"
BIN_DIR="${TARGET_DIR}/bin"
mkdir -p "${BIN_DIR}"

if [ -d "${SRC_DIR}/.git" ]; then
  if [ "${FORCE}" -eq 1 ]; then
    step "Updating existing google/xls clone at ${SRC_DIR}..."
    git -C "${SRC_DIR}" pull --ff-only || true
  else
    step "Using existing google/xls clone at ${SRC_DIR}..."
  fi
else
  step "Cloning https://github.com/google/xls.git (shallow) into ${SRC_DIR}..."
  rm -rf "${SRC_DIR}"
  git clone --depth 1 https://github.com/google/xls.git "${SRC_DIR}"
fi

step "Building Google XLS core tools with ${BAZEL_BIN} (this first-time C++ build may take 15-30 minutes)..."
cd "${SRC_DIR}"
"${BAZEL_BIN}" build -c opt \
  //xls/dslx:interpreter_main \
  //xls/dslx/ir_convert:ir_converter_main \
  //xls/tools:opt_main \
  //xls/tools:codegen_main \
  //xls/dslx:dslx_fmt \
  //xls/dslx/lsp:dslx_ls

step "Copying built XLS binaries into ${BIN_DIR}..."
for rel in \
  bazel-bin/xls/dslx/interpreter_main \
  bazel-bin/xls/dslx/ir_convert/ir_converter_main \
  bazel-bin/xls/tools/opt_main \
  bazel-bin/xls/tools/codegen_main \
  bazel-bin/xls/dslx/dslx_fmt \
  bazel-bin/xls/dslx/lsp/dslx_ls; do
  if [ -f "${SRC_DIR}/${rel}" ]; then
    cp -f "${SRC_DIR}/${rel}" "${BIN_DIR}/"
  fi
done

if [ -d "${SRC_DIR}/xls/dslx/stdlib" ]; then
  mkdir -p "${TARGET_DIR}/stdlib"
  cp -Rf "${SRC_DIR}/xls/dslx/stdlib/." "${TARGET_DIR}/stdlib/"
fi

chmod +x "${BIN_DIR}"/* 2>/dev/null || true
if [ "${OS}" = "Darwin" ]; then
  xattr -dr com.apple.quarantine "${BIN_DIR}" 2>/dev/null || true
fi

if [ ! -x "${BIN_DIR}/codegen_main" ] || [ ! -x "${BIN_DIR}/ir_converter_main" ]; then
  fail "Bazel build finished but core binaries were not found in ${BIN_DIR}."
fi

step "Verified codegen_main: $("${BIN_DIR}/codegen_main" --version 2>&1 | head -n 1 || echo ok)"
echo "RTL_STUDIO_XLS_PATH=${BIN_DIR}"
step "Google XLS installation complete."

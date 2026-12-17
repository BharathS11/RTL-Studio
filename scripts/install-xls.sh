#!/usr/bin/env bash
set -euo pipefail

# RTLStudio installer for Google XLS (DSLX) prebuilt release binaries.
# Usage: bash install-xls.sh [install_dir]

INSTALL_DIR="${1:-$HOME/xls}"
INSTALL_DIR="${INSTALL_DIR/#\~/$HOME}"

echo "[RTL Studio] Installing Google XLS (DSLX) toolchain into: ${INSTALL_DIR}"
mkdir -p "${INSTALL_DIR}"

OS="$(uname -s)"
ARCH="$(uname -m)"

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

echo "[RTL Studio] Querying latest Google XLS release from GitHub..."
LATEST_JSON="$(curl -fsSL https://api.github.com/repos/google/xls/releases/latest 2>/dev/null || true)"
DOWNLOAD_URL=""
if [ -n "${LATEST_JSON}" ] && [ -n "${ASSET_PATTERN}" ]; then
  DOWNLOAD_URL="$(printf '%s' "${LATEST_JSON}" | python3 -c "
import sys, json
data = json.load(sys.stdin)
pat = '${ASSET_PATTERN}'
for a in data.get('assets', []):
    name = a.get('name', '')
    if pat in name or (name.endswith('.tar.gz') and 'xls-' in name and pat.split('-')[0] in name.lower()):
        print(a.get('browser_download_url', ''))
        break
" 2>/dev/null || true)"
fi

if [ -z "${DOWNLOAD_URL}" ]; then
  echo "[RTL Studio] No matching prebuilt Google XLS release tarball found for ${OS}/${ARCH}."
  echo "[RTL Studio] Prebuilt tarballs are published for Linux x86_64 at https://github.com/google/xls/releases."
  echo "[RTL Studio] On macOS/other platforms, build from source with Bazel or point rtlStudio.xlsPath to your xls/bazel-bin directory."
  exit 1
fi

TMP_TAR="${INSTALL_DIR}/xls-release.tar.gz"
echo "[RTL Studio] Downloading ${DOWNLOAD_URL}..."
curl -fL --retry 3 -C - -o "${TMP_TAR}" "${DOWNLOAD_URL}"

echo "[RTL Studio] Extracting XLS binaries..."
tar -xzf "${TMP_TAR}" -C "${INSTALL_DIR}" --strip-components=1
rm -f "${TMP_TAR}"

if [ "${OS}" = "Darwin" ]; then
  xattr -dr com.apple.quarantine "${INSTALL_DIR}" 2>/dev/null || true
fi

chmod +x "${INSTALL_DIR}"/*_main "${INSTALL_DIR}"/dslx_* 2>/dev/null || true

if [ -x "${INSTALL_DIR}/codegen_main" ]; then
  echo "[RTL Studio] Verified codegen_main: $("${INSTALL_DIR}/codegen_main" --version 2>&1 | head -n 1 || echo ok)"
fi

echo "RTL_STUDIO_XLS_PATH=${INSTALL_DIR}"
echo "[RTL Studio] Google XLS installation complete."

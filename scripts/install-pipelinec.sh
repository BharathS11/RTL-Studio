#!/usr/bin/env bash
set -euo pipefail

# Automated installer for PipelineC & Pypeline (PypelineC)
# Repository: https://github.com/JulianKemmerer/PipelineC
#
# Usage: ./scripts/install-pipelinec.sh [install_dir] [--force]

INSTALL_DIR="${HOME}"
FORCE=0
REPO_URL="https://github.com/JulianKemmerer/PipelineC.git"

while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1; shift ;;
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

TARGET_DIR="${INSTALL_DIR}/PipelineC"
step() { echo "[RTL Studio] $*"; }

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required to install PipelineC / Pypeline." >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "Error: python3 (3.10+) is required to run PipelineC / Pypeline." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"

if [ -d "${TARGET_DIR}/.git" ]; then
  if [ "$FORCE" -eq 1 ]; then
    step "Updating existing PipelineC / Pypeline clone at ${TARGET_DIR}..."
    git -C "$TARGET_DIR" pull --ff-only || true
  else
    step "PipelineC / Pypeline is already cloned at ${TARGET_DIR}"
  fi
else
  step "Cloning JulianKemmerer/PipelineC into ${TARGET_DIR}..."
  rm -rf "$TARGET_DIR"
  git clone --depth 1 "$REPO_URL" "$TARGET_DIR"
fi

# Locate primary executable (prefer pypelinec if present, else pipelinec)
BIN_PATH=""
if [ -f "${TARGET_DIR}/src/pypelinec" ]; then
  chmod +x "${TARGET_DIR}/src/pypelinec" || true
  BIN_PATH="${TARGET_DIR}/src/pypelinec"
elif [ -f "${TARGET_DIR}/src/pipelinec" ]; then
  chmod +x "${TARGET_DIR}/src/pipelinec" || true
  BIN_PATH="${TARGET_DIR}/src/pipelinec"
fi

if [ -z "$BIN_PATH" ]; then
  echo "Error: Could not find src/pipelinec or src/pypelinec inside ${TARGET_DIR}." >&2
  exit 1
fi

if [ -f "${TARGET_DIR}/src/pipelinec" ]; then
  chmod +x "${TARGET_DIR}/src/pipelinec" || true
fi

step "PipelineC / Pypeline installed at ${TARGET_DIR}"
echo "RTL_STUDIO_PIPELINEC_PATH=${BIN_PATH}"

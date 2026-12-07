#!/usr/bin/env bash
# Pre-commit compliance check for QNX Global Hackathon open-source submission.
# Ensures no QNX proprietary files, disk images, license keys, or secrets exist in repo/.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FAIL=0

echo "[compliance] Scanning ${REPO_ROOT} ..."

# 1. Forbidden file extensions / names
FORBIDDEN=$(find "${REPO_ROOT}" \
  -path "${REPO_ROOT}/host/node_modules" -prune -o \
  -path "${REPO_ROOT}/.git" -prune -o \
  \( -name "*.img" -o -name "*.qcow2" -o -name "*.vmdk" -o -name "*.ifs" \
     -o -name "*.iso" -o -name "*.kev" -o -name "*.lic" -o -name "*.pem" \
     -o -name ".env" -o -name "qnxsdp-env.sh" -o -name "qnx800" \) -print)

if [[ -n "${FORBIDDEN}" ]]; then
  echo "[FAIL] Forbidden QNX/secret artifacts detected:" >&2
  echo "${FORBIDDEN}" >&2
  FAIL=1
fi

# 2. Check for oversized files (> 10 MB) outside node_modules
LARGE=$(find "${REPO_ROOT}" \
  -path "${REPO_ROOT}/host/node_modules" -prune -o \
  -path "${REPO_ROOT}/.git" -prune -o \
  -type f -size +10M -print)

if [[ -n "${LARGE}" ]]; then
  echo "[FAIL] Files larger than 10MB detected:" >&2
  echo "${LARGE}" >&2
  FAIL=1
fi

# 3. Scan for accidental API keys / private keys
SECRET_HITS=$(grep -rnE "(AIza[0-9A-Za-z_-]{35}|sk-[0-9A-Za-z]{20,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY)" \
  --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude="check_compliance.sh" \
  "${REPO_ROOT}" || true)

if [[ -n "${SECRET_HITS}" ]]; then
  echo "[FAIL] Potential secrets detected:" >&2
  echo "${SECRET_HITS}" >&2
  FAIL=1
fi

if [[ "${FAIL}" -ne 0 ]]; then
  echo "[compliance] FAILED. Remove flagged artifacts before publishing." >&2
  exit 1
fi

echo "[compliance] PASS — Repository is clean for public open-source release."

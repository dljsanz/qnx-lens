#!/usr/bin/env bash
# Sync target/ C sources into a running QNX 8.0 QEMU target (self-hosted QSTI),
# compile qnx-lens-agent + demo_rig natively, and optionally start them as root.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
QNX_HOST="${QNX_TARGET_HOST:-127.0.0.1}"
QNX_PORT="${QNX_TARGET_PORT:-2222}"
QNX_USER="${QNX_TARGET_USER:-qnxuser}"
REMOTE_DIR="/home/${QNX_USER}/qnx-lens-target"
AUTO_START="${1:-}"

SSH_OPTS=(-p "${QNX_PORT}" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null)

echo "[deploy] Uploading target/ C sources to ${QNX_USER}@${QNX_HOST}:${QNX_PORT}:${REMOTE_DIR} ..."
ssh "${SSH_OPTS[@]}" "${QNX_USER}@${QNX_HOST}" "mkdir -p ${REMOTE_DIR}"
tar -C "${REPO_ROOT}/target" -cf - . | ssh "${SSH_OPTS[@]}" "${QNX_USER}@${QNX_HOST}" "tar -C ${REMOTE_DIR} -xf -"

echo "[deploy] Compiling qnx-lens-agent and demo_rig natively inside QNX 8.0 ..."
ssh "${SSH_OPTS[@]}" "${QNX_USER}@${QNX_HOST}" "cd ${REMOTE_DIR} && make clean && make selfhosted"

if [[ "${AUTO_START}" == "--start" ]]; then
  echo "[deploy] Launching demo_rig and qnx-lens-agent as root (required for QNX 8.0 --secure-procfs)..."
  echo "[deploy] Tip: default QSTI root password is 'root'."
  ssh -t "${SSH_OPTS[@]}" "${QNX_USER}@${QNX_HOST}" \
    "su root -c 'cd ${REMOTE_DIR} && ./demo_rig/run_demo_rig.sh start && ./build/qnx-lens-agent --port 9876 --interval 200'"
else
  echo "[deploy] Build succeeded! To start on target, run:"
  echo "  $0 --start"
fi

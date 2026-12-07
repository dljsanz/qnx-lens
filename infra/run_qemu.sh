#!/usr/bin/env bash
# Launch a QNX SDP 8.0 Quick Start Target Image (QSTI) in QEMU on macOS (Apple Silicon / Intel) or Linux.
# Automatically forwards:
#   127.0.0.1:2222 -> guest:22   (SSH / SCP)
#   127.0.0.1:9876 -> guest:9876 (QNX-Lens TCP NDJSON telemetry & control)
#   127.0.0.1:8000 -> guest:8000 (optional qconn)
set -euo pipefail

ARCH="aarch64"
IMAGE=""
KERNEL=""
MEMORY="4G"
CPUS="4"
GUI="0"

usage() {
  cat <<EOF
Usage: $0 --image <path/to/qnx8-qsti.img|qcow2> [options]

Options:
  --arch <aarch64|x86_64>   Target CPU architecture (default: aarch64)
  --image <path>            Path to QNX 8.0 QSTI disk image (.img/.qcow2/.raw)
  --kernel <path>           Optional IFS kernel image (required for direct -kernel boot)
  --mem <size>              RAM size (default: 4G)
  --cpus <n>                vCPU count (default: 4)
  --gui                     Enable graphical window (default: -nographic serial console)
EOF
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch) ARCH="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --kernel) KERNEL="$2"; shift 2 ;;
    --mem) MEMORY="$2"; shift 2 ;;
    --cpus) CPUS="$2"; shift 2 ;;
    --gui) GUI="1"; shift ;;
    -h|--help) usage ;;
    *) echo "Unknown arg: $1" >&2; usage ;;
  esac
done

if [[ -z "${IMAGE}" || ! -f "${IMAGE}" ]]; then
  echo "[ERROR] Provide an existing QNX 8.0 QSTI image via --image <path>" >&2
  usage
fi

NET_ARGS=(-netdev "user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:9876-:9876,hostfwd=tcp:127.0.0.1:8000-:8000")
DISPLAY_ARGS=(-nographic)
if [[ "${GUI}" == "1" ]]; then
  if [[ "$(uname -s)" == "Darwin" ]]; then
    DISPLAY_ARGS=(-display cocoa)
  else
    DISPLAY_ARGS=(-display gtk)
  fi
fi

EXT="${IMAGE##*.}"
FMT="raw"
[[ "${EXT}" == "qcow2" ]] && FMT="qcow2"

echo "[qnx-qemu] Starting QNX 8.0 (${ARCH}), CPUs=${CPUS}, RAM=${MEMORY}"
echo "[qnx-qemu] Port forwards: SSH 127.0.0.1:2222 | QNX-Lens 127.0.0.1:9876 | qconn 127.0.0.1:8000"

if [[ "${ARCH}" == "aarch64" ]]; then
  command -v qemu-system-aarch64 >/dev/null || { echo "Install qemu first: brew install qemu" >&2; exit 1; }
  CMD=(qemu-system-aarch64
    -M virt-7.2
    -cpu cortex-a57
    -smp "${CPUS}"
    -m "${MEMORY}"
    -drive "if=none,file=${IMAGE},format=${FMT},id=hd0"
    -device virtio-blk-device,drive=hd0
    "${NET_ARGS[@]}"
    -device virtio-net-device,netdev=net0
    "${DISPLAY_ARGS[@]}"
  )
  [[ -n "${KERNEL}" ]] && CMD+=(-kernel "${KERNEL}")
  exec "${CMD[@]}"
elif [[ "${ARCH}" == "x86_64" ]]; then
  command -v qemu-system-x86_64 >/dev/null || { echo "Install qemu first: brew install qemu" >&2; exit 1; }
  CMD=(qemu-system-x86_64
    -cpu max
    -smp "${CPUS}"
    -m "${MEMORY}"
    -drive "file=${IMAGE},format=${FMT},if=ide,id=drv0"
    "${NET_ARGS[@]}"
    -device virtio-net-pci,netdev=net0,mac=52:54:00:cf:bf:ed
    -object rng-random,filename=/dev/urandom,id=rng0
    -device virtio-rng-pci,rng=rng0
    "${DISPLAY_ARGS[@]}"
  )
  [[ -n "${KERNEL}" ]] && CMD+=(-kernel "${KERNEL}")
  exec "${CMD[@]}"
else
  echo "[ERROR] Unsupported --arch '${ARCH}' (use aarch64 or x86_64)" >&2
  exit 1
fi

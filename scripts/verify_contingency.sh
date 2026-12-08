#!/usr/bin/env bash
# Automated contingency & failover verification for QNX-Lens v2.0.
# Verifies offline real QNX 8.0 recordings, CLI doctor exit-code contract (0 & 2),
# offline Perfetto trace export integrity, repository compliance, and optional
# live HTTP 200 checks on public submission deliverables (--check-public-links).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHECK_PUBLIC_LINKS=0

for arg in "$@"; do
  case "${arg}" in
    --check-public-links) CHECK_PUBLIC_LINKS=1 ;;
    -h|--help)
      echo "Usage: $0 [--check-public-links]"
      exit 0
      ;;
    *)
      echo "[contingency] Unknown argument: ${arg}" >&2
      exit 2
      ;;
  esac
done

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/qnx-lens-contingency.XXXXXX")"
trap 'rm -rf "${TMP_DIR}"' EXIT

echo "[contingency] 1/5 Verifying bundled real QNX 8.0 recordings ..."
for rec in \
  "${REPO_ROOT}/host/recordings/qnx8_normal_pi.qnxlens.ndjson" \
  "${REPO_ROOT}/host/recordings/qnx8_ipc_deadlock.qnxlens.ndjson" \
  "${REPO_ROOT}/host/recordings/qnx8_prio_inversion.qnxlens.ndjson"; do
  if [[ ! -s "${rec}" ]]; then
    echo "[FAIL] Missing or empty recording: ${rec}" >&2
    exit 1
  fi
  lines="$(wc -l < "${rec}" | tr -d ' ')"
  if [[ "${lines}" -lt 5 ]]; then
    echo "[FAIL] Recording too short (${lines} lines): ${rec}" >&2
    exit 1
  fi
  echo "  [OK] $(basename "${rec}") (${lines} lines)"
done

echo "[contingency] 2/5 Checking host build artifacts ..."
if [[ ! -f "${REPO_ROOT}/host/packages/bridge/dist/cli.js" ]]; then
  echo "  [INFO] host/packages/bridge/dist/cli.js missing; building host workspaces ..."
  npm --prefix "${REPO_ROOT}/host" run build >/dev/null
fi
echo "  [OK] CLI bundle present"

echo "[contingency] 3/5 Verifying offline CLI doctor fallback (exit 0 healthy & exit 2 deadlock) ..."
set +e
node "${REPO_ROOT}/host/packages/bridge/dist/cli.js" doctor \
  --file "${REPO_ROOT}/host/recordings/qnx8_normal_pi.qnxlens.ndjson" \
  --json > "${TMP_DIR}/doctor_normal.json"
RC_NORMAL=$?

node "${REPO_ROOT}/host/packages/bridge/dist/cli.js" doctor \
  --file "${REPO_ROOT}/host/recordings/qnx8_ipc_deadlock.qnxlens.ndjson" \
  --report "${TMP_DIR}/deadlock_report.md" \
  --json > "${TMP_DIR}/doctor_deadlock.json"
RC_DEADLOCK=$?
set -e

if [[ "${RC_NORMAL}" -ne 0 ]]; then
  echo "[FAIL] Expected exit code 0 on qnx8_normal_pi, got ${RC_NORMAL}" >&2
  exit 1
fi
if [[ "${RC_DEADLOCK}" -ne 2 ]]; then
  echo "[FAIL] Expected exit code 2 on qnx8_ipc_deadlock, got ${RC_DEADLOCK}" >&2
  exit 1
fi
if [[ ! -s "${TMP_DIR}/deadlock_report.md" ]]; then
  echo "[FAIL] Offline incident report was not generated" >&2
  exit 1
fi
echo "  [OK] Offline doctor exit codes verified (normal=0, deadlock=2, report=$(wc -c < "${TMP_DIR}/deadlock_report.md" | tr -d ' ') B)"

echo "[contingency] 4/5 Verifying offline Perfetto trace export integrity ..."
node "${REPO_ROOT}/host/packages/bridge/dist/cli.js" export-perfetto \
  --in "${REPO_ROOT}/host/recordings/qnx8_ipc_deadlock.qnxlens.ndjson" \
  --out "${TMP_DIR}/trace.perfetto.json" >/dev/null
node -e '
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!Array.isArray(data.traceEvents) || data.traceEvents.length < 50) {
  console.error("[FAIL] Invalid Perfetto traceEvents count");
  process.exit(1);
}
console.log("  [OK] Perfetto JSON valid (" + data.traceEvents.length + " traceEvents)");
' "${TMP_DIR}/trace.perfetto.json"

echo "[contingency] 5/5 Running open-source compliance check ..."
"${REPO_ROOT}/scripts/check_compliance.sh"

if [[ "${CHECK_PUBLIC_LINKS}" -eq 1 ]]; then
  echo "[contingency] Bonus: Probing public submission deliverables (HTTP 200) ..."
  for url in \
    "https://github.com/dljsanz/qnx-lens" \
    "https://dljsanz.github.io/qnx-lens/" \
    "https://dljsanz.github.io/qnx-lens/qnx8-live-microkernel-debugging/" \
    "https://youtu.be/KnIdaACsXWE"; do
    code="$(curl -sSL -o /dev/null -w '%{http_code}' --max-time 15 "${url}")"
    if [[ "${code}" != "200" ]]; then
      echo "[FAIL] Public deliverable returned HTTP ${code}: ${url}" >&2
      exit 1
    fi
    echo "  [OK] HTTP ${code} ${url}"
  done
fi

echo "[contingency] PASS — All QNX-Lens v2.0 contingency & failover checks succeeded."

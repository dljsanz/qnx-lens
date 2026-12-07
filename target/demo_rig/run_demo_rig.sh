#!/bin/sh
# Start or stop the 4-process mixed-criticality automotive demo rig on QNX 8.0.
# Usage:
#   ./demo_rig/run_demo_rig.sh start [--aps]
#   ./demo_rig/run_demo_rig.sh stop

ACTION="${1:-start}"
MODE="${2:-}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BUILD_DIR="${SCRIPT_DIR}/../build"
PID_FILE="/tmp/qnxlens_demo_rig.pids"

stop_rig() {
  if [ -f "${PID_FILE}" ]; then
    while read -r pid; do
      [ -n "${pid}" ] && kill -9 "${pid}" 2>/dev/null || true
    done < "${PID_FILE}"
    rm -f "${PID_FILE}"
  fi
  slay -f brake_ctrl planner_node lidar_resmgr infotainment_hog 2>/dev/null || true
  echo "[demo_rig] Stopped."
}

start_rig() {
  stop_rig >/dev/null 2>&1 || true
  : > "${PID_FILE}"

  if [ "${MODE}" = "--aps" ]; then
    echo "[demo_rig] Launching with APS partitions (SafetyBrake / SensorPipeline / Infotainment)..."
    on -X aps=SensorPipeline "${BUILD_DIR}/lidar_resmgr" >/tmp/lidar_resmgr.log 2>&1 &
    echo $! >> "${PID_FILE}"
    sleep 1
    on -X aps=SensorPipeline "${BUILD_DIR}/planner_node" >/tmp/planner_node.log 2>&1 &
    echo $! >> "${PID_FILE}"
    on -X aps=SafetyBrake "${BUILD_DIR}/brake_ctrl" >/tmp/brake_ctrl.log 2>&1 &
    echo $! >> "${PID_FILE}"
    on -X aps=Infotainment "${BUILD_DIR}/infotainment_hog" >/tmp/infotainment_hog.log 2>&1 &
    echo $! >> "${PID_FILE}"
  else
    echo "[demo_rig] Launching 4 mixed-criticality processes..."
    "${BUILD_DIR}/lidar_resmgr" >/tmp/lidar_resmgr.log 2>&1 &
    echo $! >> "${PID_FILE}"
    sleep 1
    "${BUILD_DIR}/planner_node" >/tmp/planner_node.log 2>&1 &
    echo $! >> "${PID_FILE}"
    "${BUILD_DIR}/brake_ctrl" >/tmp/brake_ctrl.log 2>&1 &
    echo $! >> "${PID_FILE}"
    "${BUILD_DIR}/infotainment_hog" >/tmp/infotainment_hog.log 2>&1 &
    echo $! >> "${PID_FILE}"
  fi
  echo "[demo_rig] Running PIDs: $(tr '\n' ' ' < "${PID_FILE}")"
}

case "${ACTION}" in
  start) start_rig ;;
  stop)  stop_rig ;;
  *) echo "Usage: $0 start [--aps] | stop" >&2; exit 1 ;;
esac

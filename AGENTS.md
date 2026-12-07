# QNX-Lens — AI Agent Orientation (`AGENTS.md`)

Welcome to **QNX-Lens**, a live microkernel IPC, priority-inheritance, and Adaptive Partitioning Scheduler (APS) observability workbench with a runtime Model Context Protocol (MCP) server for **QNX OS 8.0**.

## Repository Map

- `shared/protocol.schema.json` — Single source of truth for wire protocol v1 (TCP NDJSON between QNX 8.0 target `:9876` and host bridge).
- `target/agent/` — Pure ANSI C11 QNX 8.0 native microkernel probe (`qnx-lens-agent`): `/proc/<pid>/as` `devctl` (`DCMD_PROC_INFO`, `DCMD_PROC_TIDSTATUS`, `DCMD_PROC_CHANNELS`), `/dev/qnxlens` Resource Manager (`resmgr_attach`), `SchedCtl(SCHED_APS_*)` with automatic POSIX RT fallback, `tracelogger`+`traceprinter` burst capture, and `io-sock` TCP server.
- `target/demo_rig/` — 4-process mixed-criticality automotive/robotics workload (`brake_ctrl`, `lidar_resmgr`, `planner_node`, `infotainment_hog`) with deterministic chaos hooks (`stall_reply`, `ipc_deadlock`, `prio_inversion`, `cpu_hog`).
- `host/packages/shared/` — TypeScript types and Zod validators mirroring `shared/protocol.schema.json`.
- `host/packages/bridge/` — Collector bridge (`:4173`), Wait-For DAG & Tarjan deadlock detector, priority-inheritance & inversion analyzer, hybrid deterministic + BYO LLM Copilot, and `.qnxlens.ndjson` session recorder/replayer.
- `host/packages/web/` — React + Vite real-time observability workbench.
- `host/packages/mcp/` — Standards-compliant MCP server exposing 8 live QNX 8.0 runtime inspection & chaos-verification tools.
- `host/packages/mock-target/` — Wire-identical QNX 8.0 target simulator for zero-hardware host development and CI.
- `codelab/` — Official `qnx/codelabs` (`claat`) step-by-step hands-on tutorial.
- `infra/` — Reproducible QEMU launcher (`run_qemu.sh`), one-command QNX deploy (`deploy_to_qnx.sh`), slim `qcc` Docker cross-compiler, and `[module=aps]` IFS guide.

## QNX 8.0 Rules for Agents Editing This Repo

1. **Networking**: QNX 8.0 retired `io-pkt`; link standard `-lsocket` for `io-sock` without legacy 7.1 `path_to_io-sock` flags.
2. **Hardened `/proc`**: QNX 8.0 enables `--secure-procfs` by default; `qnx-lens-agent` must probe privileges and run as `root` (or with `PROCMGR_AID_DEBUG`/`PROCMGR_AID_TRACE`).
3. **APS Portability**: Always probe `SchedCtl(SCHED_APS_QUERY_PARMS)` at startup; degrade cleanly to POSIX RT stats when `ENOSYS` is returned.
4. **License Hygiene**: Never commit QNX SDP binaries, proprietary headers, `.img`/`.qcow2`/`.ifs` target images, `.kev` captures, or license keys. Run `./scripts/check_compliance.sh` before every commit.

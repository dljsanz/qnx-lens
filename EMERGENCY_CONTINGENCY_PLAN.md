# QNX-Lens v2.0 — Emergency Contingency & Failover Playbook

> **Scope**: Runtime failover, target recovery, judge evaluation fallbacks, CI/MCP resilience, and public submission deliverable continuity for **QNX-Lens v2.0** (QNX Global Hackathon).  
> **Automated Check**: Run `./scripts/verify_contingency.sh` (or `./scripts/verify_contingency.sh --check-public-links` to also probe public deliverables).

---

## 1. Incident Severity & Escalation Matrix

| Severity | Definition | Target RTO | Primary Fallback |
|---|---|---:|---|
| **P0 (Critical)** | Live QNX target unreachable, stuck deadlock, or broken public submission link during judging | `< 30 s` | Auto-reconnect + zero-restart switch to bundled real QNX 8.0 recordings (`demo:replay`) or `dev:mock` |
| **P1 (Degraded)** | Missing optional QNX features (`APS`, `traceprinter`), `--secure-procfs` restriction, or LLM API timeout | `< 5 s` (automatic) | Deterministic POSIX RT / `/proc` / Tarjan SCC + `git apply`-verified C diffs |
| **P2 (Operational)** | Host port collision, malformed `.qnxlens.ndjson` upload, or MCP client bridge URL mismatch | `< 60 s` | Env override (`PORT`, `QNX_LENS_BRIDGE_URL`), schema rejection without process crash, CLI offline mode |

---

## 2. Full-Stack Contingency Scenarios (C1–C10)

### C1. Judge Has No QNX SDP, QEMU, or Hardware Target
- **Trigger**: Evaluating QNX-Lens on macOS, Linux, or Windows without QNX OS 8.0 QSTI or cross-compiler.
- **Built-In Fallback**:
  - Three authentic, unmodified live captures recorded on `QNX qnxqemu 8.0.0 x86pc x86_64` (`procnto-smp-instr`) are bundled in `host/recordings/`:
    - `qnx8_normal_pi.qnxlens.ndjson` (healthy 50 Hz baseline + PI)
    - `qnx8_ipc_deadlock.qnxlens.ndjson` (live cross-process `lidar_resmgr ⇄ planner_node` cycle + `tracelogger` burst)
    - `qnx8_prio_inversion.qnxlens.ndjson` (live `PTHREAD_PRIO_NONE` priority inversion)
  - A wire-identical interactive simulator (`@qnx-lens/mock-target`) supports full 1-click Chaos Lab without QEMU.
- **Recovery Commands**:
  ```bash
  # Option A: Replay real QNX 8.0 live captures (zero QEMU, ~10 s)
  npm --prefix host run demo:replay
  # Option B: Interactive Chaos Lab simulator
  npm --prefix host run dev:mock
  # Option C: Offline CLI doctor + Perfetto export directly from recording
  npm --prefix host run cli -- doctor --file host/recordings/qnx8_ipc_deadlock.qnxlens.ndjson
  ```
- **Verification**: Web cockpit opens at `http://127.0.0.1:4173` with `REPLAY` or `MOCK SIM` status beacon and full Process Deep-Dive, Time-Travel Scrubber, Perfetto export, and `git apply`-verified C diffs.

---

### C2. Live QNX 8.0 Target TCP Disconnect, QEMU Freeze, or `qnx-lens-agent` Crash
- **Trigger**: TCP `:9876` drops (`ECONNRESET` / timeout), QEMU guest stalls, or target agent exits.
- **Built-In Automatic Mitigation**:
  - `TcpQnxAdapter` (`host/packages/bridge/src/adapters.ts`) automatically retries TCP connection with exponential backoff starting at `500 ms` without crashing the Bridge (`:4173`) or Web UI.
  - Pending host commands fail fast with structured `{ ok: false, message: "command_timeout" }` after `5000 ms` instead of hanging UI/MCP callers.
  - Rolling 300-frame in-memory history remains scrubbable and exportable to Perfetto even while disconnected.
- **Operator Recovery Steps**:
  1. Probe target reachability via UI Connection Modal (`POST /api/target/probe`) or CLI:
     ```bash
     npm --prefix host run cli -- status --target 127.0.0.1:9876
     ```
  2. Restart target daemons inside QNX 8.0 without rebooting QEMU:
     ```bash
     ./infra/deploy_to_qnx.sh --start
     ```
  3. If QEMU itself is hung, terminate and reboot QSTI with host forwarding (`:2222` SSH, `:9876` QNX-Lens, `:8000` qconn):
     ```bash
     ./infra/run_qemu.sh --arch x86_64 --image ~/qnx-images/qnx8-qsti.qcow2 --kernel ~/qnx-images/ifs.bin
     ```
  4. **Zero-Downtime Demo Escape Hatch**: In the cockpit Connection Modal, switch immediately from `LIVE` to `REPLAY` or `MOCK SIM` without restarting the Bridge.

---

### C3. QNX 8.0 `--secure-procfs` Permission Restriction (`procfs_scope: "self_only"`)
- **Trigger**: `qnx-lens-agent` launched as non-root user on QNX 8.0 with `--secure-procfs` active.
- **Built-In Automatic Mitigation**:
  - `target/agent/procfs_probe.c` probes `/proc/1/as` at startup and explicitly surfaces `procfs_scope: "self_only"` in telemetry instead of crashing or emitting empty silent failures.
  - UI, CLI, and `qnx_get_system_overview` display actionable remediation guidance.
- **Operator Recovery Steps**:
  - Run `qnx-lens-agent` as `root` (as handled automatically by `./infra/deploy_to_qnx.sh --start`) or grant `PROCMGR_AID_PUBLIC_CHANNEL` / read access via QNX `secpol` policy.

---

### C4. Missing Optional APS Package (`<sys/sched_aps.h>`) or `traceprinter` Binary on Stock QSTI
- **Trigger**: Building against base QNX Everywhere SDP 8.0 (no optional APS add-on) or running `tracelogger` burst on stock QSTI without `traceprinter`.
- **Built-In Automatic Mitigation**:
  - `target/agent/aps_probe.c` guards APS headers with `__has_include(<sys/sched_aps.h>)` and transparently degrades to **`POSIX RT`** per-process CPU/priority reporting (`aps_enabled: false`) with zero host changes.
  - `target/agent/trace_burst.c` searches four locations automatically: `/usr/bin/traceprinter`, `/system/bin/traceprinter`, `/tmp/traceprinter`, and `PATH`.
- **Operator Recovery Steps**:
  ```bash
  # Copy traceprinter from host SDP to QNX 8.0 target
  scp -P 2222 "$QNX_TARGET/x86_64/usr/bin/traceprinter" root@127.0.0.1:/tmp/traceprinter
  ssh -p 2222 root@127.0.0.1 "chmod +x /tmp/traceprinter"
  ```

---

### C5. Chaos Lab Deadlock Fails to Clear or `demo_rig` Becomes Unresponsive
- **Trigger**: Injected `ipc_deadlock`, `stall_reply`, `prio_inversion`, or `cpu_hog` remains active after experiment.
- **Built-In Automatic Mitigation**:
  - `lidar_resmgr.c` and `planner_node.c` arm `TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, 1200ms)` on pre-opened FDs so synchronous cycles automatically unwind in `< 1.2 s` upon fault clear.
  - MCP tool `qnx_clear_fault_and_verify` captures before/after metrics and verifies quantitative recovery (`deadlocksResolved`, `latencyReductionPct`).
- **Operator Recovery Steps**:
  ```sh
  # Tier 1: Direct /dev/qnxlens kernel Resource Manager override inside QNX 8.0
  echo "fault:none" > /dev/qnxlens
  cat /dev/qnxlens

  # Tier 2: Hard restart demo_rig if a process was externally killed
  slay -f brake_ctrl lidar_resmgr planner_node infotainment_hog 2>/dev/null || true
  /tmp/qnx-lens/demo_rig/run_demo_rig.sh
  ```

---

### C6. External LLM Provider Unavailable, Key Missing, Rate-Limited, or Malformed JSON
- **Trigger**: `GEMINI_API_KEY` / `OPENAI_API_KEY` unset, network offline, HTTP 429/5xx, or non-JSON LLM output.
- **Built-In Automatic Mitigation**:
  - `host/packages/bridge/src/aiCopilot.ts` enforces a strict `8000 ms` `AbortController` timeout and validates JSON structure via `tryMergeLlmJson()`.
  - On any failure or offline state, the system **instantly falls back to the deterministic engine** (`diagnoseDeterministic` + Tarjan SCC + `fixPatches.ts`), guaranteeing `git apply --check`-verified C unified diffs and exact PID/TID/CHID evidence chips (evidence refs and C patches are never hallucinated by an LLM).
- **Operator Recovery Steps**: No intervention required; offline/air-gapped operation is a first-class mode.

---

### C7. Host Port Collision or Malformed `.qnxlens.ndjson` Upload
- **Trigger**: Another local service occupies `:4173` (Bridge), `:5173` (Vite Web), `:9876` (Target TCP), or `:2222` (QEMU SSH), or a user drops a corrupted file into Drag-and-Drop Replay.
- **Built-In Automatic Mitigation**:
  - `POST /api/replay/upload` validates every line against `@qnx-lens/shared` Zod schemas (`SnapshotMessageSchema` / `TraceSummaryMessageSchema`) and returns a structured HTTP 400 without terminating the Bridge server.
- **Operator Recovery Steps**:
  ```bash
  # Inspect occupying processes (macOS / Linux)
  lsof -iTCP:4173 -iTCP:9876 -sTCP:LISTEN

  # Override Bridge port cleanly
  PORT=4174 QNX_LENS_MODE=replay node host/packages/bridge/dist/index.js
  # Point MCP server to custom Bridge port
  QNX_LENS_BRIDGE_URL=http://127.0.0.1:4174 npm --prefix host run mcp
  ```

---

### C8. MCP Server (`stdio`) Cannot Reach Bridge or Incident Report Write Path Error
- **Trigger**: AI client invokes any of the 9 MCP tools while Bridge is down, or passes an unsafe `save_path` to `qnx_export_incident_report`.
- **Built-In Automatic Mitigation**:
  - `qnx_export_incident_report` confines file writes strictly inside `process.cwd()` or `os.tmpdir()` (rejecting path traversal).
  - MCP tools return structured diagnostic error payloads rather than crashing the `stdio` transport.
- **Operator Recovery Steps**:
  1. Confirm Bridge health: `curl -sf http://127.0.0.1:4173/api/health`.
  2. If Bridge cannot be started, use the standalone offline CLI escape hatch:
     ```bash
     npm --prefix host run cli -- doctor --file host/recordings/qnx8_ipc_deadlock.qnxlens.ndjson --report /tmp/qnx_incident.md
     ```

---

### C9. Perfetto Export Integrity or `git apply` Patch Drift After Code Edits
- **Trigger**: Refactors to `target/demo_rig/*.c` desync generated C unified diffs, or high-rate snapshots risk unbounded memory growth.
- **Built-In Automatic Mitigation**:
  - Bridge caps in-memory timeline history to a fixed `300`-frame rolling ring buffer.
  - Vitest suites (`@qnx-lens/bridge` 30 tests + `@qnx-lens/mcp` 19 tests) actively run `git apply --check` against real `target/demo_rig/*.c` sources and assert `unpairedFlows: 0` on Perfetto exports.
- **Operator Recovery Steps**: Run `./scripts/smoke_e2e.sh` before every release commit; fix any failing diff or flow test before pushing.

---

### C10. Public Submission Deliverable Outage (GitHub / GitHub Pages Codelab / YouTube / Devpost)
- **Trigger**: Broken GitHub Pages asset, stale `claat` build, accidentally private video, or compliance regression before the Dec 15, 2026 14:00 EST judging deadline.
- **Verification & Recovery Steps**:
  ```bash
  # 1. Verify offline fallbacks, compliance, and live public HTTP 200 status
  ./scripts/verify_contingency.sh --check-public-links

  # 2. Rebuild official claat Codelab if codelab/docs/ drifted
  ./codelab/build_codelab.sh

  # 3. Verify zero secrets / zero QNX proprietary binaries before any git push
  ./scripts/check_compliance.sh
  ```
- **Deliverable Redundancy**:
  - GitHub Repository: `https://github.com/dljsanz/qnx-lens`
  - Interactive Codelab (GitHub Pages): `https://dljsanz.github.io/qnx-lens/qnx8-live-microkernel-debugging/` (local source mirrored in `codelab/qnx8-live-microkernel-debugging.md` & `codelab/docs/`)
  - Public 1080p Demo Video: `https://youtu.be/KnIdaACsXWE` (local master retained outside git for immediate re-upload if needed)
  - Devpost Submission: `https://devpost.com/software/qnx-lens-jksy76`

---

## 3. CLI `qnx-lens doctor` Exit-Code Runbook (CI / Automation)

| Exit Code | Meaning | Automated Action |
|---:|---|---|
| **`0`** | Healthy (`brake_ctrl` p99 within threshold, 0 deadlocks, 0 critical anomalies) | Gate passes; safe to deploy / demo |
| **`1`** | Warning (latency threshold breached, APS/RT pressure, or non-deadlock stall) | Attach `--report incident.md` to CI artifact; inspect `qnx_inspect_aps_and_rt` |
| **`2`** | Critical (live IPC deadlock cycle or `PRIORITY_INVERSION` detected) | Block release; emit `git apply`-verified C diffs via `--report`; run `clear_fault` recovery |
| **`3`** | Transport / CLI / File error (target unreachable, invalid NDJSON, bad arguments) | Switch to `--file host/recordings/...` fallback or inspect `:9876` / `:4173` connectivity |

---

## 4. Pre-Judging Quick Verification Checklist

1. `./scripts/verify_contingency.sh` exits **`0`** (confirms all 3 QNX 8.0 recordings, offline `doctor` exit codes `0` & `2`, offline Perfetto export JSON integrity, and compliance check).
2. `./scripts/smoke_e2e.sh` exits **`0`** (6/6 stages + 49/49 Vitest PASS).
3. `./scripts/verify_contingency.sh --check-public-links` confirms `HTTP 200` across GitHub repo, GitHub Pages Codelab, and YouTube demo URL.

# QNX-Lens v2.0

**Live Microkernel IPC, Priority-Inheritance & APS Observability Workbench + Perfetto Exporter, CI CLI & 9-Tool Runtime AI MCP Server for QNX OS 8.0**

[![QNX OS 8.0 Verified](https://img.shields.io/badge/Verified-Live%20QNX%20OS%208.0.0%20(procnto--smp--instr)-0284c7?style=flat-square)](#verified-live-qnx-os-80-quantitative-results)
[![Zero Eclipse](https://img.shields.io/badge/Host-macOS%20%7C%20Linux%20%7C%20Windows%20(Zero%20Eclipse)-10b981?style=flat-square)](#10-second-judge-quickstart-real-qnx-80-recordings)
[![MCP Server](https://img.shields.io/badge/AI%20Runtime-9%20MCP%20Tools%20(stdio)-8b5cf6?style=flat-square)](#runtime-ai-diagnostics-9-mcp-tools)
[![Perfetto + CLI](https://img.shields.io/badge/Workflow-Perfetto%20Export%20%2B%20qnx--lens%20CLI-06b6d4?style=flat-square)](#whats-new-in-v20--daily-driver-qnx-80-workbench)
[![Official claat Codelab](https://img.shields.io/badge/Codelab-Official%20qnx%2Fcodelabs%20(claat)-f59e0b?style=flat-square)](#official-qnx-codelab-8-steps--40-min)
[![License: MIT](https://img.shields.io/badge/License-MIT-334155?style=flat-square)](LICENSE)

> **A daily-driver QNX OS 8.0 microkernel observability workbench—zero Eclipse Momentics required.**  
> **QNX-Lens** streams live synchronous `MsgSend`/`MsgReceive`/`MsgReply` Wait-For graphs, kernel **Priority Inheritance (`priority != real_priority`)**, **Adaptive Partitioning Scheduler (APS)** budgets, and paired **`tracelogger`** latency percentiles straight from `/proc/<pid>/as` into an interactive browser cockpit, **Perfetto (`ui.perfetto.dev`)**, a CI-ready **`qnx-lens` CLI**, and a **9-tool Model Context Protocol (MCP) server** that outputs `git apply`-verified C unified diffs and Markdown incident reports.

![QNX-Lens Architecture](codelab/assets/architecture.svg)

---

## Verified Live QNX OS 8.0 Quantitative Results

Measured live on **`QNX qnxqemu 8.0.0 x86pc x86_64`** (`procnto-smp-instr`, `io-sock`, `--secure-procfs`, 28 OS processes / 154 threads) running in **QEMU 11.1.4 on Apple Silicon macOS** (4 vCPU / 4 GB RAM), cross-compiled with QNX SDP 8.0 `qcc` (`-std=gnu11 -D_QNX_SOURCE -O2 -Wall -Wextra`, 0 errors / 0 warnings on both `x86_64` and `aarch64le`):

| Live QNX 8.0 Scenario | `brake_ctrl` 50 Hz Loop (p99) | `tracelogger` / Perfetto / CLI Evidence | Live Detection & Recovery Proof |
|---|---|---|---|
| **Normal 50 Hz Safety Loop** (`none`) | **`173–301 μs`** (nominal `280 μs`, `0` misses) | `tracelogger` paired IPC `p50 = 84.03 μs / max = 87.03 μs`; Perfetto export: `28` procs, `154` threads, `unpairedFlows: 0` | `qnx-lens status` & `doctor` exit **`0`**; full Deep-Dive on `procnto-smp-instr` (PID 1, 30 live threads) |
| **Live Cross-Process IPC Deadlock → One-Click Recovery** (`ipc_deadlock`) | **`11,285 μs → 273 μs (-97.6%)`** *(peak `1,203,329 μs → 173 μs`, `-100.0%`)* | `qnx-lens doctor --report` exits **`2`**, emits `8,731`-byte Incident Report + 2 C Unified Diffs passing **`git apply --check`** | Tarjan SCC flags `lidar_resmgr ⇄ planner_node` + live QNX PI (`30 → 50 +20`); cleared & verified (`Deadlocks: 1 → 0`, `Anomalies: 1 → 0`) |
| **Live `PTHREAD_PRIO_NONE` Priority Inversion** (`prio_inversion`) | **`41.3 ms`** (`> 20 ms` deadline breached) | `tracelogger` paired IPC `max = 14,073.63 μs` | **`PRIORITY_INVERSION`** + **`DEADLINE_MISS`** flagged live; Copilot emits `git apply`-verified `PTHREAD_PRIO_INHERIT` patch |

### Live QNX OS 8.0 v2.0 Cockpit Captures

**1. Live QNX 8.0 Normal 50 Hz Baseline (`28` OS Processes / `154` Threads, Time-Travel Scrubber & Interactive Topology)**

![Live QNX 8.0 v2 Normal Baseline](codelab/assets/live_qnx8_v2_01_normal.png)

**2. Process Deep-Dive Inspector on Non-Demo Kernel `procnto-smp-instr` (PID 1, `30` Real Threads via `DCMD_PROC_TIDSTATUS`)**

![Live QNX 8.0 Process Deep-Dive Inspector on procnto-smp-instr](codelab/assets/live_qnx8_v2_02_drawer_procnto.png)

**3. Live IPC Deadlock + Syntax-Highlighted `git apply`-Verified C Unified Diff & Markdown Incident Report**

![Live QNX 8.0 IPC Deadlock and Unified Diff](codelab/assets/live_qnx8_v2_03_deadlock_diff.png)

**4. One-Click Clear Fault & Quantitative Before vs After Recovery Proof (`11,285 μs → 273 μs`, `-97.6%`, `VERIFIED`)**

![Live QNX 8.0 Before vs After Recovery Proof](codelab/assets/live_qnx8_v2_04_recovery_proof.png)

---

## What's New in v2.0 — Daily-Driver QNX 8.0 Workbench

1. **Process Deep-Dive Inspector (`GET /api/processes`, `GET /api/process/:pid`)**: Click any of QNX 8.0's 28+ OS or user processes (`procnto-smp-instr`, `io-sock`, `sshd`, `lidar_resmgr`, etc.) to inspect every `DCMD_PROC_TIDSTATUS` thread, `DCMD_PROC_CHANNELS` queue depth, inbound/outbound `coid`/`scoid` IPC peer connections, parent/child PID jumps, and 1-click `tracelogger` capture.
2. **Perfetto Export (`ui.perfetto.dev`) + Time-Travel Scrubber + Drag-and-Drop Replay**:
   - Export any live history buffer or `.qnxlens.ndjson` file via `GET /api/export/perfetto` directly into **`https://ui.perfetto.dev`** (verified on live QNX 8.0: 28 processes, 154 threads, `unpairedFlows: 0`; on 20-frame golden capture: 661 events `M:182, X:196, s:120, f:120, C:40, i:3`).
   - Scrub backward/forward across the rolling 300-frame timeline with a green/amber/red anomaly heat strip (`GET /api/history`, `POST /api/replay/control`) or drag-and-drop any `.qnxlens.ndjson` file (`POST /api/replay/upload`) for offline team post-mortems.
3. **Developer CLI Companion (`qnx-lens`)**:
   ```bash
   # Live status summary directly over TCP (:9876) or via Host Bridge (:4173)
   npm --prefix host run cli -- status --target 127.0.0.1:9876

   # CI-ready health gate (exit 0=healthy, 1=warning/latency, 2=critical deadlock/PI, 3=error)
   # Writes a GitHub-flavored Markdown Incident Report with git-apply-verified C diffs
   npm --prefix host run cli -- doctor --target 127.0.0.1:9876 --report incident.md --p99-threshold-us 2000

   # Capture live QNX 8.0 frames and export straight to Perfetto Chrome Trace JSON
   npm --prefix host run cli -- record --target 127.0.0.1:9876 --duration 5s --out capture.qnxlens.ndjson
   npm --prefix host run cli -- export-perfetto --in capture.qnxlens.ndjson --out trace.perfetto.json
   ```
4. **Graphical Multi-Target Connection Switcher (`POST /api/target/probe`)**: Live TCP protocol probe reporting real RTT (`1 ms` on local QEMU), `protocolVerified: true`, QNX version/arch/`procfs_scope`/process count, QEMU/RPi5/Custom presets, 1-click `x86_64`/`aarch64le` deploy commands, and zero-restart Live/Replay/Mock switching.
5. **Interactive Topology & Actionable AI Fix Copilot**:
   - Zoom (`0.5×–3×`), pan, `Fit`, process/PID search, hover transitive upstream/downstream IPC wait-chain highlighting, and click-to-inspect on any node or IPC edge.
   - Deterministic + hybrid LLM engine generates syntax-highlighted C11/QNX **Unified Diffs** verified via `git apply --check` against `target/demo_rig/*.c`, clickable PID/TID/CHID `Evidence` chips, and 1-click **Markdown Incident Reports** (`POST /api/incident-report`, `GET /api/incident-report.md`).

---

## Comparison vs Existing QNX Tools

| Capability | Legacy Eclipse Momentics | `pidin` + `tracelogger` CLI | Offline `.kev` Converters | Static Porting Assistants | **QNX-Lens v2.0** |
|---|---|---|---|---|---|
| **Zero-Eclipse macOS / Linux / Windows Host** | No (heavy Eclipse IDE) | SSH terminal only | Partial (offline post-mortem) | Yes (code-only) | **Yes (Web Cockpit + `qnx-lens` CLI)** |
| **Live 5 Hz IPC Topology + Any-Process Deep-Dive** | Static snapshots | Manual text parsing | Offline timeline only | No runtime visibility | **Zoom/Pan SVG + 28-Process `/proc` Drawer** |
| **Instant Cross-Process Deadlock Detection** | Manual thread hunt | Manual PID cross-check | Post-facto only | No | **Tarjan SCC (`< 1 ms`) + Time-Travel Scrub** |
| **Perfetto (`ui.perfetto.dev`) + CI Exit-Code CLI** | Proprietary `.kev` | Manual `traceprinter` | Static `.kev` only | No | **Live/Offline Perfetto + `qnx-lens doctor`** |
| **Actionable C Diffs + Incident Reports + AI MCP** | None | None | None | Static code edits only | **9 MCP Tools + `git apply` Diffs + Recovery Proof** |

---

## 10-Second Judge Quickstart (Real QNX 8.0 Recordings)

Experience the full v2.0 Web Cockpit, Process Deep-Dive, Time-Travel Scrubber, Perfetto export, `git apply`-verified C Unified Diffs, Incident Reports, and 9 MCP tools in 10 seconds—no QNX SDP or QEMU required:

```bash
cd host
npm install

# Option 1: Replay real QNX OS 8.0.0 live recordings (.qnxlens.ndjson)
npm run demo:replay
# -> Builds all workspaces and serves the cockpit at http://127.0.0.1:4173

# Option 2: Interactive wire-identical QNX 8.0 simulator (live 1-click Chaos Lab without QEMU)
npm run dev:mock
# -> Open http://127.0.0.1:4173 (or run `npm run dev:web` for Vite dev server on :5173)
```

> **Data Transparency Note**: All three bundled recordings in `host/recordings/` (`qnx8_normal_pi.qnxlens.ndjson`, `qnx8_ipc_deadlock.qnxlens.ndjson`, and `qnx8_prio_inversion.qnxlens.ndjson`) are **100% real live captures recorded on QNX OS 8.0.0 (`procnto-smp-instr`, `x86_64`) in QEMU 11.1.4**—each containing 20 real `live_qnx` snapshots plus 1 real `tracelogger` + `traceprinter` burst summary (`skippedLines: 0`). For interactive fault injection without booting QEMU, switch to **`MOCK SIM`** (`npm run dev:mock`).

---

## Live QNX 8.0 QEMU Quickstart (Apple Silicon macOS & Linux)

Run QNX-Lens against a live **QNX SDP 8.0 Quick Start Target Image (QSTI)** in QEMU 10+/11+ (or on a Raspberry Pi 5):

```bash
# 1. Boot QNX 8.0 QSTI with automatic hostfwd (SSH :2222, QNX-Lens :9876, qconn :8000)
./infra/run_qemu.sh --arch x86_64 --image ~/qnx-images/qnx8-qsti.qcow2 --kernel ~/qnx-images/ifs.bin
#    (Or pass --arch aarch64 for an ARM64 QSTI)

# 2. In a second terminal: sync target/ C sources, compile natively inside QNX 8.0,
#    and start demo_rig + qnx-lens-agent as root (required by QNX 8.0 --secure-procfs)
./infra/deploy_to_qnx.sh --start

# 3. In a third terminal: connect the Host Bridge + Web Cockpit to live QNX 8.0 (:9876)
cd host
npm run build
npm run dev:live
# -> Open http://127.0.0.1:4173 (status beacon turns LIVE QNX 8.0)
```

Inside QNX 8.0, interact directly with the native `/dev/qnxlens` Resource Manager:

```sh
cat /dev/qnxlens                           # Live JSON metrics straight from /dev/qnxlens
echo "fault:ipc_deadlock" > /dev/qnxlens   # Inject a real recoverable cross-process IPC deadlock
echo "fault:none" > /dev/qnxlens           # Clear fault and restore <300us braking loop
```

---

## QNX 8.0 Native API Evidence Table

Every QNX-specific capability is implemented in zero-dependency C (`-std=gnu11 -D_QNX_SOURCE -O2 -Wall -Wextra`, 0 errors / 0 warnings on `x86_64` and `aarch64le`) directly inside `target/`:

| QNX OS 8.0 Technology / API | Purpose in QNX-Lens | Source File & Exact Lines |
|---|---|---|
| **`DCMD_PROC_INFO`** (`<sys/procfs.h>`) | Reads live PID, parent PID, and UID from `/proc/<pid>/as` | [`target/agent/procfs_probe.c`](target/agent/procfs_probe.c) (L175) |
| **`DCMD_PROC_MAPDEBUG_BASE`** | Resolves true executable basenames (`procnto-smp-instr`, `brake_ctrl`, `lidar_resmgr`) | [`target/agent/procfs_probe.c`](target/agent/procfs_probe.c) (L186) |
| **`DCMD_PROC_CHANNELS`** (2-call pattern) | Enumerates per-process message channels (`chid`) and live `send`/`receive`/`reply` queue depths | [`target/agent/procfs_probe.c`](target/agent/procfs_probe.c) (L86–91) |
| **`DCMD_PROC_TIDSTATUS`** (sparse TID walk) | Extracts `state`, `policy`, `priority` vs `real_priority` (**Priority Inheritance**), `last_cpu`, `sutime`, and exact `blocked.connect.{pid,chid,coid,scoid}` | [`target/agent/procfs_probe.c`](target/agent/procfs_probe.c) (L115–133) |
| **QNX 8.0 `--secure-procfs` Scope Probe** | Probes `/proc/1/as` at startup; reports `procfs_scope: "full" \| "self_only"` with actionable `root`/`secpol` guidance | [`target/agent/procfs_probe.c`](target/agent/procfs_probe.c) (L74–81), [`target/agent/main.c`](target/agent/main.c) (L118, L132–137) |
| **User-Space Resource Managers** (`dispatch_create`, `iofunc_func_init`, `resmgr_attach`, `MsgReply`) | Mounts `/dev/qnxlens` (live control & metrics), `/dev/lidar` (base prio 15), and `/dev/planner` (prio 30) | [`target/agent/resmgr_ctrl.c`](target/agent/resmgr_ctrl.c) (L142–163), [`target/demo_rig/lidar_resmgr.c`](target/demo_rig/lidar_resmgr.c) (L144, L183), [`target/demo_rig/planner_node.c`](target/demo_rig/planner_node.c) (L128–135) |
| **`PTHREAD_PRIO_INHERIT` vs Explicit `PTHREAD_PRIO_NONE`** | Protects `/dev/qnxlens` with `PTHREAD_PRIO_INHERIT`; explicitly opts out via `PTHREAD_PRIO_NONE` in `/dev/lidar` (since QNX Neutrino enables PI by default) for genuine Priority Inversion | [`target/agent/resmgr_ctrl.c`](target/agent/resmgr_ctrl.c) (L179–180), [`target/demo_rig/lidar_resmgr.c`](target/demo_rig/lidar_resmgr.c) (L48–54) |
| **Pre-Opened FD + `TimerTimeout(1200ms)` Recoverable Deadlock** | Arms `_NTO_TIMEOUT_SEND \| _NTO_TIMEOUT_REPLY` on a pre-opened FD so `open()` never consumes the one-shot kernel timeout; clean `<1.2s` unwind on `clear_fault` | [`target/demo_rig/lidar_resmgr.c`](target/demo_rig/lidar_resmgr.c) (L99–128), [`target/demo_rig/planner_node.c`](target/demo_rig/planner_node.c) (L37–84) |
| **Adaptive Partitioning Scheduler (`SchedCtl(SCHED_APS_*)`)** | Guarded by `__has_include(<sys/sched_aps.h>)`; probes `SCHED_APS_QUERY_PARMS` + `SYSPAGE_ENTRY(qtime)->cycles_per_sec` and streams `PARTITION_STATS` / `QUERY_PARTITION` | [`target/agent/aps_probe.c`](target/agent/aps_probe.c) (L6, L18–30, L43–62) |
| **Kernel Instrumentation (`tracelogger` + `traceprinter`)** | Parses `TRACE_CYCLES_PER_SEC::`, hex `t:0x...` cycle timestamps, and pairs `SND_MESSAGE` / `MSG_REPLYV` by `rcvid` for real p50/p95/p99/max IPC latency | [`target/agent/trace_burst.c`](target/agent/trace_burst.c) (L42–188, L259–295) |
| **QNX 8.0 `io-sock` Networking (`-lsocket`) & `libc` Threads** | Non-blocking `TCP_NODELAY` NDJSON server on `:9876`; compiled with `-std=gnu11 -D_QNX_SOURCE` and `-lsocket` only (QNX 8.0 integrates `pthread` into `libc`) | [`target/agent/tcp_server.c`](target/agent/tcp_server.c) (L21–149), [`target/Makefile`](target/Makefile) (L18, L20) |
| **Hard Real-Time `SCHED_FIFO` Control Loop** | 50 Hz (`20 ms`) safety-critical `brake_ctrl` (prio 50) measuring exact `CLOCK_MONOTONIC` p50/p99 latency & deadline misses | [`target/demo_rig/brake_ctrl.c`](target/demo_rig/brake_ctrl.c) (L23–41, L60–91) |

---

## Mixed-Criticality Chaos Lab & Priority Inheritance

![Priority Inheritance vs Priority Inversion and IPC Deadlock](codelab/assets/ipc-priority-inheritance.svg)

| Scenario | Trigger (`/dev/qnxlens`, Web, CLI, or MCP) | Microkernel Behavior Observed in QNX-Lens |
|---|---|---|
| **Healthy + PI** | `none` | `brake_ctrl` (prio `50`, `SCHED_FIFO`) calls `/dev/lidar`; kernel boosts `lidar_resmgr` (`priority > real_priority`). Live QNX 8.0 loop stays `173–301 μs` (`0` misses). |
| **ResMgr Stall** | `stall_reply` | `lidar_resmgr` delays `MsgReply()` by `120 ms`; `brake_ctrl` pins in `STATE_REPLY` and breaches its `20,000 μs` hard deadline. |
| **IPC Deadlock** | `ipc_deadlock` | `lidar_resmgr` and `planner_node` synchronously read each other's pre-opened FDs under `TimerTimeout(1200ms)`; Tarjan SCC flags the cycle in `< 1 ms`, emits `git apply` C diffs, and `clear_fault` recovers `-97.6%` to `-100.0%`. |
| **Priority Inversion** | `prio_inversion` | Prio `10` worker holds explicit `PTHREAD_PRIO_NONE` mutex while prio `25` `infotainment_hog` starves it (`brake_p99 = 41.3 ms`); Copilot outputs `git apply`-verified `PTHREAD_PRIO_INHERIT` patch. |
| **CPU Hog (APS)** | `cpu_hog` | `infotainment_hog` saturates non-critical CPU budget while `SafetyBrake` stays protected under `20 ms`. |

---

## Runtime AI Diagnostics: 9 MCP Tools

`@qnx-lens/mcp` exposes live QNX 8.0 runtime telemetry, `git apply`-verified fix diffs, Markdown incident reports, and controlled chaos verification over `stdio` JSON-RPC using `@modelcontextprotocol/sdk`. Ready-to-paste configs for **Claude Desktop, Claude Code, Cursor, and Gemini CLI** live in [`host/packages/mcp/examples/mcp-config.json`](host/packages/mcp/examples/mcp-config.json).

| # | MCP Tool | Inputs | What It Returns / Does |
|---|---|---|---|
| 1 | `qnx_get_system_overview` | *(none)* | Target arch, kernel (`procnto-smp-instr`), `procfs_scope`, APS status, connection mode, process & anomaly counts |
| 2 | `qnx_get_ipc_graph` | `only_blocked?` | Live IPC Wait-For DAG (`nodes`, `edges` with `SEND`/`REPLY` + `chid`, and active PI boosts); optionally filter to blocked edges |
| 3 | `qnx_detect_anomalies` | `include_diagnosis?`, `question?` | Active deadlocks, priority inversions, stalls, APS saturation, deadline misses, clickable `evidence_refs`, and `git apply`-verified `fix_patches` (`diff` blocks) |
| 4 | `qnx_inspect_aps_and_rt` | *(none)* | APS partition budgets/usage/critical time/bankruptcies, or per-process POSIX RT CPU breakdown when `aps_enabled=false` |
| 5 | `qnx_get_process_threads` | `pid?`, `process_name?` | Detailed `/proc/<pid>/as` threads (`state`, `policy`, `priority`, `real_priority`, `last_cpu`, `blocked.*`) for any OS/user process |
| 6 | `qnx_capture_trace_burst` | `duration_ms?` (`100–5000`) | Triggers target `tracelogger` + `traceprinter` burst and returns context switches, IPC call counts & real paired latency percentiles |
| 7 | `qnx_run_chaos_experiment` | `scenario`, `delay_ms?` | Injects `stall_reply`, `ipc_deadlock`, `prio_inversion`, or `cpu_hog` via `/dev/qnxlens` |
| 8 | `qnx_clear_fault_and_verify` | `verify_wait_ms?` (`800`), `latency_threshold_us?` (`2000`) | Captures `before` baseline, clears fault, polls `/api/state`, and returns quantitative `before`/`after`/`delta` recovery proof (`latencyReductionPct`, `deadlocksResolved`, `anomaliesResolved`, `apsProtected`, `verified`) |
| 9 | `qnx_export_incident_report` | `question?`, `history_index?`, `save_path?` | Generates a GitHub-flavored Markdown incident report (current or historical time-travel frame) with `git apply` C diffs and verification checklist; safely confines optional `save_path` to `cwd` / `os.tmpdir()` |

Quick registration for **Claude Code**:

```bash
claude mcp add qnx-lens -e QNX_LENS_BRIDGE_URL=http://127.0.0.1:4173 -- \
  node /ABSOLUTE/PATH/TO/qnx-lens/host/packages/mcp/dist/index.js
```

---

## Official QNX Codelab (8 Steps, ~40 Min)

QNX-Lens includes a complete, hands-on tutorial following the official [`github.com/qnx/codelabs`](https://github.com/qnx/codelabs) metadata and Google `claat` standard—filling the gap for **Apple Silicon macOS + QEMU 10+/11+ + QNX 8.0 live microkernel debugging**:

- **Markdown Source**: [`codelab/qnx8-live-microkernel-debugging.md`](codelab/qnx8-live-microkernel-debugging.md)
- **Exported Static Site (GitHub Pages)**: [`codelab/docs/qnx8-live-microkernel-debugging/index.html`](codelab/docs/qnx8-live-microkernel-debugging/index.html)
- **Rebuild Locally**: `./codelab/build_codelab.sh`

**8 Timed Steps (40:00 total, each with an executable Verify Checkpoint)**:
1. Overview & Why Microkernel Observability Differs from Linux *(3:00)*
2. Boot QNX 8.0 QSTI on Apple Silicon macOS (or Linux) with QEMU 10+ *(8:00)*
3. QNX 8.0 Under the Hood: Secure Procfs, `io-sock`, and Fine-Grained Locking *(4:00)*
4. Build a Thread-Safe QNX 8.0 Resource Manager (`/dev/lidar` and `/dev/qnxlens`) *(7:00)*
5. Probe Live IPC, Process Deep-Dive, and Priority Inheritance via `/proc` `devctl` (`DCMD_PROC_TIDSTATUS`) *(6:00)*
6. Run the Chaos Lab: Deadlocks, `tracelogger`, Time-Travel + Perfetto, C Diffs & `qnx-lens` CLI *(5:00)*
7. Connect an AI Agent (Claude / Gemini / Cursor) via the 9-Tool QNX-Lens MCP Server *(4:00)*
8. Optional: Enable APS (`[module=aps]`) via `mkqnximage` and Deploy to Raspberry Pi 5 *(3:00)*

---

## Limitations & Environment Notes

- **Optional APS Package (`<sys/sched_aps.h>`)**: The base QNX Everywhere SDP 8.0 distribution does not include the separate Adaptive Partitioning Scheduler optional header `<sys/sched_aps.h>`. `target/agent/aps_probe.c` guards APS compilation with `__has_include(<sys/sched_aps.h>)` (L6) and runs in clean **`POSIX RT`** fallback mode on stock QSTI images (`aps_enabled: false`). Installing the APS add-on and booting `[module=aps]` automatically unlocks live APS partition budgets and bankruptcy counters without changing host code.
- **`traceprinter` Binary on Stock QSTI**: While `tracelogger` is present in stock QNX 8.0 QSTI, `traceprinter` lives in the host SDP at `$QNX_TARGET/x86_64/usr/bin/traceprinter` (or `aarch64le/usr/bin/traceprinter`). Copy `traceprinter` to `/tmp/traceprinter` or `/usr/bin/traceprinter` on the target (`trace_burst.c` checks `/usr/bin/traceprinter`, `/system/bin/traceprinter`, `/tmp/traceprinter`, and `PATH`).
- **QEMU TCG Latency Baseline on Apple Silicon**: Running the `x86_64` QSTI on Apple Silicon macOS uses QEMU 11.1.4 TCG binary translation, where healthy unloaded `brake_ctrl` 50 Hz latency measures `136–301 μs` (`tracelogger` paired IPC `p50 = 84.03 μs`). Running on native `x86_64` KVM or ARM64 Raspberry Pi 5 hardware further tightens jitter.

---

## Repository Structure & Automated Verification

```text
.
├── shared/protocol.schema.json     # Wire protocol v1 JSON Schema (TCP NDJSON :9876)
├── target/                         # Zero-dependency QNX OS 8.0 C code (-std=gnu11 -D_QNX_SOURCE)
│   ├── agent/                      # qnx-lens-agent (procfs, APS, /dev/qnxlens, trace_burst, io-sock TCP)
│   ├── demo_rig/                   # 4-process mixed-criticality workload + run_demo_rig.sh
│   ├── common/                     # Zero-malloc json_buf + shared fault_ipc.h
│   └── tests/                      # Portable host C11 unit tests
├── host/                           # Node.js + TypeScript Monorepo (npm workspaces)
│   ├── packages/shared/            # Frozen TypeScript types + Zod schemas
│   ├── packages/mock-target/       # Wire-identical QNX 8.0 simulator (in-process & TCP :9876)
│   ├── packages/bridge/            # Collector (:4173), Tarjan SCC, Perfetto export, Fix Diffs, Incident Reports, qnx-lens CLI
│   ├── packages/web/               # React + Vite cockpit (Deep-Dive Drawer, Time-Travel, DiffViewer, ConnectionModal)
│   ├── packages/mcp/               # 9-tool Model Context Protocol server + client configs
│   └── recordings/                 # 3 real live QNX OS 8.0.0 QEMU .qnxlens.ndjson captures
├── codelab/                        # Official qnx/codelabs claat Markdown, SVGs, v2.0 live PNGs & docs/
├── infra/                          # run_qemu.sh, deploy_to_qnx.sh, slim qcc Dockerfile, APS IFS guide
├── EMERGENCY_CONTINGENCY_PLAN.md   # Full-stack failover, target recovery, CLI/MCP & submission playbook
└── scripts/                        # smoke_e2e.sh, verify_contingency.sh, check_compliance.sh
```

Verified passing across all suites:
- **`./scripts/smoke_e2e.sh`**: **6/6 stages PASS** (C11 host tests, 5-workspace TS build, Vitest, live Bridge + Web + Replay + MCP stdio E2E, `claat` Codelab export, compliance check).
- **`./scripts/verify_contingency.sh`**: **PASS** (offline QNX 8.0 recordings, CLI `doctor` exit codes `0` & `2`, offline Perfetto export JSON integrity, compliance, and optional `--check-public-links` HTTP 200 verification).
- **Vitest**: **49/49 PASS** (`@qnx-lens/bridge` **30/30** including `git apply --check` on every generated diff; `@qnx-lens/mcp` **19/19**).
- **QNX SDP 8.0 `qcc` dual-arch cross-compile**: **`x86_64` & `aarch64le` 0 errors / 0 warnings**.
- **Emergency Failover & Recovery Playbook**: See [`EMERGENCY_CONTINGENCY_PLAN.md`](EMERGENCY_CONTINGENCY_PLAN.md) for 10 full-stack contingency scenarios (zero-QEMU replay/mock fallbacks, TCP auto-reconnect, `--secure-procfs` & APS/traceprinter degradation, deadlock unwind, offline deterministic Copilot fallback, port collision handling, and public deliverable verification).

## License

Released under the [MIT License](LICENSE). QNX OS 8.0 target images and SDP headers are **not** included in this repository; obtain a free non-commercial QNX Everywhere license at [qnx.com/getqnx](https://www.qnx.com/getqnx).

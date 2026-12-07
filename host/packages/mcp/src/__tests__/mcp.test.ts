import http from "node:http";
import { mkdtemp, readFile, rm, stat, symlink, writeFile as writeFileFs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type {
  DiagnosisResult,
  EnrichedTelemetry,
  FaultScenario,
  FixPatch,
  IncidentReport,
  TraceSummaryMessage
} from "@qnx-lens/shared";
import { BridgeClientError, QnxBridgeClient } from "../client.js";
import { TOOL_NAMES, createQnxLensMcpServer } from "../tools.js";

interface MockBridgeController {
  url: string;
  activeFault: FaultScenario;
  lastDelayMs: number | undefined;
  lastDiagnoseQuestion: string | undefined;
  lastTraceDurationMs: number | undefined;
  lastIncidentReportBody: Record<string, unknown> | undefined;
  /** Number of /api/state polls to remain in faulted state after POST /api/fault/clear */
  clearSettlePollsRemaining: number;
  /** If true, /api/fault/clear does NOT actually clear the fault (simulates failed recovery) */
  refuseClearRecovery: boolean;
  /** If set, force next request to return this HTTP status code */
  forceErrorStatus: number | null;
  reset(): void;
  close(): Promise<void>;
}

function buildTelemetry(fault: FaultScenario, seq: number): EnrichedTelemetry {
  const isDeadlock = fault === "ipc_deadlock";
  const isStall = fault === "stall_reply";
  const isPrioInv = fault === "prio_inversion";
  const isCpuHog = fault === "cpu_hog";

  const brakeLastUs = isDeadlock
    ? 28_400
    : isStall
      ? 24_100
      : isPrioInv
        ? 14_500
        : isCpuHog
          ? 740
          : 420;
  const brakeP99Us = isDeadlock
    ? 31_200
    : isStall
      ? 26_000
      : isPrioInv
        ? 18_200
        : isCpuHog
          ? 920
          : 610;

  const anomalies: EnrichedTelemetry["anomalies"] = [];
  const deadlocks: EnrichedTelemetry["graph"]["deadlocks"] = [];

  if (isDeadlock) {
    deadlocks.push({
      pids: [200, 300],
      names: ["lidar_resmgr", "planner_node"],
      edges: [
        { from: "lidar_resmgr", to: "planner_node", state: "REPLY", chid: 2 },
        { from: "planner_node", to: "lidar_resmgr", state: "REPLY", chid: 1 }
      ]
    });
    anomalies.push({
      id: "anom-deadlock-1",
      kind: "IPC_DEADLOCK",
      severity: "critical",
      title: "Synchronous IPC Deadlock Cycle Detected",
      summary: "lidar_resmgr <-> planner_node cyclic MsgSendv/REPLY wait blocking brake_ctrl",
      involvedPids: [200, 300, 400],
      involvedNames: ["lidar_resmgr", "planner_node", "brake_ctrl"],
      evidence: { cycle: ["lidar_resmgr", "planner_node"] }
    });
  }

  if (isStall) {
    anomalies.push({
      id: "anom-stall-1",
      kind: "RESMGR_STALL",
      severity: "critical",
      title: "Resource Manager MsgReplyv Stall",
      summary: "lidar_resmgr delayed reply on /dev/lidar exceeding 50Hz safety budget",
      involvedPids: [200, 400],
      involvedNames: ["lidar_resmgr", "brake_ctrl"],
      evidence: { brakeLastUs }
    });
  }

  if (isPrioInv) {
    anomalies.push({
      id: "anom-pi-1",
      kind: "PRIORITY_INVERSION",
      severity: "warning",
      title: "Unmitigated Priority Inversion on non-PI Mutex",
      summary: "Background prio-10 worker holds non-PI mutex while infotainment_hog (prio 25) preempts",
      involvedPids: [200, 500, 400],
      involvedNames: ["lidar_resmgr", "infotainment_hog", "brake_ctrl"],
      evidence: { sync_id: "0xdeadbeef" }
    });
  }

  if (isCpuHog) {
    anomalies.push({
      id: "anom-aps-1",
      kind: "APS_SATURATION",
      severity: "warning",
      title: "Infotainment APS Partition Saturated",
      summary: "Infotainment reached 15.0% / 15.0% APS cap while SafetyBrake remained protected",
      involvedPids: [500],
      involvedNames: ["infotainment_hog"],
      evidence: { partition: "Infotainment", usagePct: 15, budgetPct: 15 }
    });
  }

  return {
    snapshot: {
      v: 1,
      type: "snapshot",
      seq,
      ts_ns: 1_700_000_000_000_000 + seq * 200_000_000,
      host: {
        arch: "aarch64",
        qnx_ver: "8.0.0",
        kernel: "procnto-smp-instr",
        cpus: 4,
        aps_enabled: true,
        procfs_scope: "full",
        source_mode: "mock",
        resmgr_path: "/dev/qnxlens"
      },
      processes: [
        {
          pid: 1,
          ppid: 0,
          name: "procnto-smp-instr",
          role: "kernel",
          aps_partition_id: 0,
          channels: [{ chid: 1, flags: 0 }],
          threads: [
            {
              tid: 1,
              name: "idle-0",
              state: "RUNNING",
              policy: "FIFO",
              priority: 0,
              real_priority: 0,
              last_cpu: 0,
              sutime_ns: 120_000_000,
              blocked: { kind: "none" }
            }
          ]
        },
        {
          pid: 200,
          ppid: 1,
          name: "lidar_resmgr",
          role: "resmgr",
          resmgr_path: "/dev/lidar",
          aps_partition_id: 2,
          channels: [{ chid: 1, flags: 1, receive_queue: 1, reply_queue: isDeadlock ? 2 : 1 }],
          threads: [
            {
              tid: 1,
              name: "resmgr-worker",
              state: isDeadlock ? "REPLY" : "RECEIVE",
              policy: "FIFO",
              priority: 50,
              real_priority: 15,
              last_cpu: 1,
              sutime_ns: 45_000_000,
              blocked: isDeadlock
                ? { kind: "connect", pid: 300, chid: 2, coid: 5 }
                : { kind: "channel", chid: 1 }
            }
          ]
        },
        {
          pid: 300,
          ppid: 1,
          name: "planner_node",
          role: "compute",
          resmgr_path: "/dev/planner",
          aps_partition_id: 2,
          channels: [{ chid: 2, flags: 1 }],
          threads: [
            {
              tid: 1,
              name: "planner-main",
              state: isDeadlock ? "REPLY" : "RECEIVE",
              policy: "FIFO",
              priority: 30,
              real_priority: 30,
              last_cpu: 2,
              sutime_ns: 33_000_000,
              blocked: isDeadlock
                ? { kind: "connect", pid: 200, chid: 1, coid: 4 }
                : { kind: "channel", chid: 2 }
            }
          ]
        },
        {
          pid: 400,
          ppid: 1,
          name: "brake_ctrl",
          role: "safety",
          aps_partition_id: 1,
          channels: [],
          threads: [
            {
              tid: 1,
              name: "brake-50hz",
              state: "REPLY",
              policy: "FIFO",
              priority: 50,
              real_priority: 50,
              last_cpu: 0,
              sutime_ns: 88_000_000,
              blocked: { kind: "connect", pid: 200, chid: 1, coid: 3 }
            }
          ]
        },
        {
          pid: 500,
          ppid: 1,
          name: "infotainment_hog",
          role: "noncritical",
          aps_partition_id: 3,
          channels: [],
          threads: [
            {
              tid: 1,
              name: "ui-render",
              state: isCpuHog || isPrioInv ? "RUNNING" : "NANOSLEEP",
              policy: "RR",
              priority: isPrioInv ? 25 : 12,
              real_priority: isPrioInv ? 25 : 12,
              last_cpu: 3,
              sutime_ns: isCpuHog ? 980_000_000 : 12_000_000,
              blocked: { kind: "none" }
            }
          ]
        }
      ],
      aps: [
        {
          id: 0,
          name: "System",
          budget_pct: 20,
          usage_pct: 5.5,
          critical_used_ns: 0,
          bankruptcies: 0
        },
        {
          id: 1,
          name: "SafetyBrake",
          budget_pct: 40,
          usage_pct: 8.2,
          critical_budget_ns: 5_000_000,
          critical_used_ns: 200_000,
          bankruptcies: 0
        },
        {
          id: 2,
          name: "SensorPipeline",
          budget_pct: 25,
          usage_pct: 11.4,
          critical_used_ns: 0,
          bankruptcies: 0
        },
        {
          id: 3,
          name: "Infotainment",
          budget_pct: 15,
          usage_pct: isCpuHog ? 15.0 : 4.0,
          critical_used_ns: 0,
          bankruptcies: isCpuHog ? 3 : 0
        }
      ],
      rig_metrics: {
        active_fault: fault,
        brake_loop_hz: 50,
        brake_last_latency_us: brakeLastUs,
        brake_p50_us: 390,
        brake_p99_us: brakeP99Us,
        deadline_misses: isDeadlock || isStall ? 4 : 0,
        lidar_frames_total: 1000 + seq,
        resmgr_device: "/dev/lidar"
      }
    },
    connection: {
      mode: "mock",
      connected: true,
      targetAddr: "in-process-mock",
      recording: false,
      recordedFrames: 0
    },
    graph: {
      nodes: [
        {
          pid: 1,
          name: "procnto-smp-instr",
          role: "kernel",
          threadCount: 1,
          maxEffectivePrio: 0,
          maxBasePrio: 0,
          piActive: false,
          inDeadlock: false,
          cpuPct: 3.1,
          apsPartitionId: 0
        },
        {
          pid: 200,
          name: "lidar_resmgr",
          role: "resmgr",
          resmgrPath: "/dev/lidar",
          threadCount: 1,
          maxEffectivePrio: 50,
          maxBasePrio: 15,
          piActive: true,
          inDeadlock: isDeadlock,
          cpuPct: 7.4,
          apsPartitionId: 2
        },
        {
          pid: 300,
          name: "planner_node",
          role: "compute",
          resmgrPath: "/dev/planner",
          threadCount: 1,
          maxEffectivePrio: 30,
          maxBasePrio: 30,
          piActive: false,
          inDeadlock: isDeadlock,
          cpuPct: 4.0,
          apsPartitionId: 2
        },
        {
          pid: 400,
          name: "brake_ctrl",
          role: "safety",
          threadCount: 1,
          maxEffectivePrio: 50,
          maxBasePrio: 50,
          piActive: false,
          inDeadlock: false,
          cpuPct: 8.2,
          apsPartitionId: 1
        },
        {
          pid: 500,
          name: "infotainment_hog",
          role: "noncritical",
          threadCount: 1,
          maxEffectivePrio: isPrioInv ? 25 : 12,
          maxBasePrio: isPrioInv ? 25 : 12,
          piActive: false,
          inDeadlock: false,
          cpuPct: isCpuHog ? 15.0 : 4.0,
          apsPartitionId: 3
        }
      ],
      edges: [
        {
          id: "400:1->200:1",
          fromPid: 400,
          fromTid: 1,
          fromName: "brake_ctrl",
          toPid: 200,
          toName: "lidar_resmgr",
          state: "REPLY",
          chid: 1,
          coid: 3,
          clientPrio: 50,
          serverEffectivePrio: 50,
          serverBasePrio: 15,
          priorityInherited: true,
          inDeadlock: false
        },
        ...(isDeadlock
          ? [
              {
                id: "200:1->300:2",
                fromPid: 200,
                fromTid: 1,
                fromName: "lidar_resmgr",
                toPid: 300,
                toName: "planner_node",
                state: "REPLY" as const,
                chid: 2,
                coid: 5,
                clientPrio: 50,
                serverEffectivePrio: 30,
                serverBasePrio: 30,
                priorityInherited: false,
                inDeadlock: true
              },
              {
                id: "300:1->200:1",
                fromPid: 300,
                fromTid: 1,
                fromName: "planner_node",
                toPid: 200,
                toName: "lidar_resmgr",
                state: "REPLY" as const,
                chid: 1,
                coid: 4,
                clientPrio: 30,
                serverEffectivePrio: 50,
                serverBasePrio: 15,
                priorityInherited: false,
                inDeadlock: true
              }
            ]
          : [])
      ],
      deadlocks
    },
    piEvents: [
      {
        pid: 200,
        tid: 1,
        processName: "lidar_resmgr",
        basePrio: 15,
        effectivePrio: 50,
        boostDelta: 35,
        causedByPid: 400,
        causedByName: "brake_ctrl"
      }
    ],
    anomalies,
    jitterHistory: [
      { seq: seq - 1, tsMs: Date.now() - 200, lastUs: brakeLastUs, p99Us: brakeP99Us, fault },
      { seq, tsMs: Date.now(), lastUs: brakeLastUs, p99Us: brakeP99Us, fault }
    ],
    latestTrace: null
  };
}

function buildTrace(durationMs: number): TraceSummaryMessage {
  return {
    v: 1,
    type: "trace_summary",
    id: `trace-${durationMs}`,
    ts_ns: 1_700_000_005_000_000,
    duration_ms: durationMs,
    total_events: 14_820,
    context_switches: 2_310,
    ipc_calls: {
      msg_sendv: 1_120,
      msg_receivev: 1_118,
      msg_replyv: 1_118,
      pulses: 340
    },
    ipc_latency_us: {
      p50: 42,
      p95: 185,
      p99: 410,
      max: 890
    },
    top_talkers: [
      { from: "brake_ctrl", to: "lidar_resmgr", count: 50, avg_us: 380 },
      { from: "planner_node", to: "lidar_resmgr", count: 48, avg_us: 210 }
    ]
  };
}

const MOCK_PI_DIFF = [
  "--- a/target/demo_rig/lidar_resmgr.c",
  "+++ b/target/demo_rig/lidar_resmgr.c",
  "@@ -50,5 +50,5 @@",
  "     pthread_mutexattr_t mattr;",
  "     pthread_mutexattr_init(&mattr);",
  "-    pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_NONE);",
  "+    pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_INHERIT);",
  "     pthread_mutex_init(&g_no_pi_lock, &mattr);",
  ""
].join("\n");

const MOCK_DEADLOCK_DIFF = [
  "--- a/target/demo_rig/lidar_resmgr.c",
  "+++ b/target/demo_rig/lidar_resmgr.c",
  "@@ -110,4 +110,4 @@",
  "     TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &timeout_ns, NULL);",
  "-    read(g_planner_fd, buf, sizeof(buf));",
  "+    MsgSendPulse(g_planner_coid, -1, PULSE_CODE_FRAME_READY, 0);",
  "     return EOK;",
  ""
].join("\n");

/** undefined = Bridge omitted the field (older Bridge), exercising the recommendedFixC fallback. */
function mockFixPatches(fault: FaultScenario): FixPatch[] | undefined {
  if (fault === "none") return [];
  if (fault === "cpu_hog") return undefined;
  const piPatch: FixPatch = {
    id: "pi-inherit-lidar",
    title: "Enable priority inheritance on g_no_pi_lock",
    file: "target/demo_rig/lidar_resmgr.c",
    language: "c",
    rationale: "A PTHREAD_PRIO_INHERIT mutex lets the holder run at the waiter's priority, bounding the inversion.",
    qnxApis: ["pthread_mutexattr_setprotocol", "PTHREAD_PRIO_INHERIT"],
    unifiedDiff: MOCK_PI_DIFF
  };
  const deadlockPatch: FixPatch = {
    id: "deadlock-pulse-lidar",
    title: "Replace synchronous back-call to /dev/planner with MsgSendPulse",
    file: "target/demo_rig/lidar_resmgr.c",
    language: "c",
    rationale: "A pulse is non-blocking, so lidar_resmgr can no longer wait on planner_node while planner_node waits on it.",
    qnxApis: ["MsgSendPulse", "TimerTimeout"],
    unifiedDiff: MOCK_DEADLOCK_DIFF
  };
  if (fault === "ipc_deadlock") return [deadlockPatch, { ...piPatch, id: "pi-inherit-lidar-2" }];
  return [piPatch];
}

async function startMockBridgeServer(): Promise<MockBridgeController> {
  let seq = 1;
  let activeFault: FaultScenario = "none";
  let pendingClearedFault: FaultScenario | null = null;
  let lastDelayMs: number | undefined;
  let lastDiagnoseQuestion: string | undefined;
  let lastTraceDurationMs: number | undefined;
  let lastIncidentReportBody: Record<string, unknown> | undefined;
  let clearSettlePollsRemaining = 0;
  let refuseClearRecovery = false;
  let forceErrorStatus: number | null = null;
  let latestTrace: TraceSummaryMessage | null = null;

  const readJsonBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";

    if (forceErrorStatus !== null) {
      const code = forceErrorStatus;
      forceErrorStatus = null;
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Simulated Bridge failure (${code})` }));
      return;
    }

    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    try {
      if (method === "GET" && url === "/api/health") {
        sendJson(200, { ok: true, mode: "mock", connected: true, uptimeMs: 12_345 });
        return;
      }

      if (method === "GET" && url === "/api/state") {
        let effectiveFault = activeFault;
        if (pendingClearedFault !== null) {
          if (clearSettlePollsRemaining > 0) {
            clearSettlePollsRemaining -= 1;
            effectiveFault = pendingClearedFault;
          } else {
            pendingClearedFault = null;
            effectiveFault = activeFault;
          }
        }
        const telemetry = buildTelemetry(effectiveFault, seq++);
        telemetry.latestTrace = latestTrace;
        sendJson(200, telemetry);
        return;
      }

      if (method === "GET" && url === "/api/anomalies") {
        const telemetry = buildTelemetry(activeFault, seq++);
        sendJson(200, {
          anomalies: telemetry.anomalies,
          deadlocks: telemetry.graph.deadlocks,
          piEvents: telemetry.piEvents
        });
        return;
      }

      if (method === "GET" && url === "/api/aps") {
        const telemetry = buildTelemetry(activeFault, seq++);
        sendJson(200, {
          apsEnabled: telemetry.snapshot.host.aps_enabled,
          partitions: telemetry.snapshot.aps,
          processCpu: telemetry.graph.nodes.map((n) => ({
            pid: n.pid,
            name: n.name,
            role: n.role,
            cpuPct: n.cpuPct,
            apsPartitionId: n.apsPartitionId
          }))
        });
        return;
      }

      if (method === "GET" && url === "/api/trace/latest") {
        sendJson(200, latestTrace);
        return;
      }

      if (method === "GET" && url === "/api/recordings") {
        sendJson(200, { files: ["qnx8_normal_pi.qnxlens.ndjson", "qnx8_ipc_deadlock.qnxlens.ndjson"] });
        return;
      }

      if (method === "POST" && url === "/api/fault") {
        const body = await readJsonBody(req);
        activeFault = (body.scenario as FaultScenario) ?? "none";
        lastDelayMs = typeof body.delayMs === "number" ? body.delayMs : undefined;
        pendingClearedFault = null;
        sendJson(200, {
          ok: true,
          ack: {
            v: 1,
            type: "ack",
            id: `fault-${seq}`,
            ok: true,
            message: `Injected ${activeFault}`
          }
        });
        return;
      }

      if (method === "POST" && url === "/api/fault/clear") {
        const prevFault = activeFault;
        if (!refuseClearRecovery) {
          if (clearSettlePollsRemaining > 0) {
            pendingClearedFault = prevFault;
          }
          activeFault = "none";
        }
        sendJson(200, {
          ok: true,
          ack: {
            v: 1,
            type: "ack",
            id: `clear-${seq}`,
            ok: true,
            message: "Fault cleared"
          }
        });
        return;
      }

      if (method === "POST" && url === "/api/trace/capture") {
        const body = await readJsonBody(req);
        const durationMs = typeof body.durationMs === "number" ? body.durationMs : 1000;
        lastTraceDurationMs = durationMs;
        latestTrace = buildTrace(durationMs);
        sendJson(200, { ok: true, trace: latestTrace });
        return;
      }

      if (method === "POST" && url === "/api/diagnose") {
        const body = await readJsonBody(req);
        lastDiagnoseQuestion = typeof body.question === "string" ? body.question : undefined;
        const diagnosis: DiagnosisResult = {
          generatedAt: new Date().toISOString(),
          engine: "deterministic",
          severity: activeFault === "none" ? "healthy" : "critical",
          headline:
            activeFault === "ipc_deadlock"
              ? "Cyclic synchronous IPC deadlock between lidar_resmgr and planner_node"
              : "QNX 8.0 system operating normally with active Priority Inheritance",
          rootCause:
            activeFault === "ipc_deadlock"
              ? "Both servers called MsgSendv() synchronously while holding a pending client reply."
              : "No anomalies detected.",
          qnxMechanism: "Synchronous MsgSendv/MsgReceivev/MsgReplyv with transitive Priority Inheritance.",
          evidenceChain: [
            `active_fault=${activeFault}`,
            "lidar_resmgr priority boosted 15 -> 50 via brake_ctrl"
          ],
          recommendedFixC: "MsgSendPulse(coid, -1, PULSE_CODE_UPDATE, 0);",
          verificationSteps: ["Clear fault via /dev/qnxlens", "Confirm brake_last_latency_us < 1000us"]
        };
        const patches = mockFixPatches(activeFault);
        if (patches !== undefined) {
          diagnosis.fixPatches = patches;
          diagnosis.evidenceRefs =
            activeFault === "none"
              ? []
              : [
                  {
                    label: "Server blocked in REPLY on planner channel",
                    pid: 200,
                    tid: 1,
                    chid: 2,
                    coid: 5,
                    processName: "lidar_resmgr",
                    state: "REPLY"
                  },
                  { label: "Safety client waiting on /dev/lidar", pid: 400, processName: "brake_ctrl" }
                ];
        }
        sendJson(200, diagnosis);
        return;
      }

      if (method === "POST" && url === "/api/incident-report") {
        const body = await readJsonBody(req);
        lastIncidentReportBody = body;
        const fault = activeFault;
        const report: IncidentReport = {
          generatedAt: "2026-12-07T18:40:00.000Z",
          title: fault === "none" ? "QNX 8.0 target healthy" : `QNX 8.0 incident: ${fault}`,
          severity: fault === "none" ? "healthy" : "critical",
          filename: `qnxlens-incident-${fault}-2026-12-07T18-40-00Z.md`,
          markdown: [
            `# QNX 8.0 incident: ${fault}`,
            "",
            "| Field | Value |",
            "|---|---|",
            `| History index | ${typeof body.historyIndex === "number" ? body.historyIndex : "latest"} |`,
            "",
            "## Proposed fix",
            "",
            "```diff",
            MOCK_PI_DIFF.trimEnd(),
            "```",
            ""
          ].join("\n")
        };
        sendJson(200, report);
        return;
      }

      sendJson(404, { error: `Unknown endpoint ${method} ${url}` });
    } catch (err) {
      sendJson(500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    get activeFault() {
      return activeFault;
    },
    set activeFault(value: FaultScenario) {
      activeFault = value;
    },
    get lastDelayMs() {
      return lastDelayMs;
    },
    get lastDiagnoseQuestion() {
      return lastDiagnoseQuestion;
    },
    get lastTraceDurationMs() {
      return lastTraceDurationMs;
    },
    get lastIncidentReportBody() {
      return lastIncidentReportBody;
    },
    get clearSettlePollsRemaining() {
      return clearSettlePollsRemaining;
    },
    set clearSettlePollsRemaining(value: number) {
      clearSettlePollsRemaining = value;
    },
    get refuseClearRecovery() {
      return refuseClearRecovery;
    },
    set refuseClearRecovery(value: boolean) {
      refuseClearRecovery = value;
    },
    get forceErrorStatus() {
      return forceErrorStatus;
    },
    set forceErrorStatus(value: number | null) {
      forceErrorStatus = value;
    },
    reset() {
      activeFault = "none";
      pendingClearedFault = null;
      lastDelayMs = undefined;
      lastDiagnoseQuestion = undefined;
      lastTraceDurationMs = undefined;
      lastIncidentReportBody = undefined;
      clearSettlePollsRemaining = 0;
      refuseClearRecovery = false;
      forceErrorStatus = null;
      latestTrace = null;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  };
}

function parseJsonBlock(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  expect(content.length).toBeGreaterThanOrEqual(2);
  expect(content[0]?.type).toBe("text");
  expect(content[1]?.type).toBe("text");
  return JSON.parse(content[1]!.text!) as Record<string, unknown>;
}

describe("@qnx-lens/mcp server & client", () => {
  let bridge: MockBridgeController;
  let mcpClient: Client;
  let closePair: () => Promise<void>;

  beforeAll(async () => {
    bridge = await startMockBridgeServer();
    const httpClient = new QnxBridgeClient({ baseUrl: bridge.url });
    const sleepCalls: number[] = [];
    const server = createQnxLensMcpServer(httpClient, {
      sleep: async (ms: number) => {
        sleepCalls.push(ms);
        await new Promise((r) => setTimeout(r, Math.min(ms, 15)));
      }
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    mcpClient = new Client({ name: "qnx-lens-test-client", version: "1.0.0" }, { capabilities: {} });

    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    closePair = async () => {
      await mcpClient.close();
      await server.close();
    };
  });

  beforeEach(() => {
    bridge.reset();
  });

  afterAll(async () => {
    await closePair();
    await bridge.close();
  });

  it("exposes all 9 QNX-Lens MCP tools with exact parameter schemas", async () => {
    const listed = await mcpClient.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toHaveLength(9);
    expect(names).toEqual([...TOOL_NAMES].sort());
    for (const tool of listed.tools) {
      expect(tool.description && tool.description.length > 20).toBe(true);
      expect(tool.inputSchema.type).toBe("object");
    }

    const byName = new Map(listed.tools.map((t) => [t.name, t]));
    expect(Object.keys(byName.get("qnx_get_ipc_graph")?.inputSchema.properties ?? {})).toEqual([
      "only_blocked"
    ]);
    expect(
      Object.keys(byName.get("qnx_detect_anomalies")?.inputSchema.properties ?? {}).sort()
    ).toEqual(["include_diagnosis", "question"]);
    expect(
      Object.keys(byName.get("qnx_clear_fault_and_verify")?.inputSchema.properties ?? {}).sort()
    ).toEqual(["latency_threshold_us", "verify_wait_ms"]);
    expect(
      Object.keys(byName.get("qnx_export_incident_report")?.inputSchema.properties ?? {}).sort()
    ).toEqual(["history_index", "question", "save_path"]);
  });

  it("1. qnx_get_system_overview returns QNX host, workload, and 50Hz brake telemetry", async () => {
    const result = await mcpClient.callTool({ name: "qnx_get_system_overview", arguments: {} });
    expect(result.isError).toBeFalsy();
    const data = parseJsonBlock(result);
    expect(result.structuredContent).toEqual(data);
    expect((data.host as Record<string, unknown>).qnx_ver).toBe("8.0.0");
    expect((data.counts as Record<string, unknown>).processes).toBe(5);
    expect((data.counts as Record<string, unknown>).activePiEvents).toBe(1);
    expect((data.rigMetrics as Record<string, unknown>).brake_loop_hz).toBe(50);
  });

  it("2. qnx_get_ipc_graph returns wait-for topology and supports only_blocked filtering", async () => {
    bridge.activeFault = "ipc_deadlock";
    const fullRes = await mcpClient.callTool({ name: "qnx_get_ipc_graph", arguments: {} });
    expect(fullRes.isError).toBeFalsy();
    const fullData = parseJsonBlock(fullRes);
    expect(fullData.nodeCount).toBe(5);
    expect(fullData.deadlockCount).toBe(1);
    expect((fullData.edges as unknown[]).length).toBe(3);

    const blockedRes = await mcpClient.callTool({
      name: "qnx_get_ipc_graph",
      arguments: { only_blocked: true }
    });
    const blockedData = parseJsonBlock(blockedRes);
    expect(blockedData.onlyBlocked).toBe(true);
    expect(blockedData.nodeCount).toBe(3); // brake_ctrl, lidar_resmgr, planner_node
  });

  it("3. qnx_detect_anomalies detects deadlocks and invokes /api/diagnose", async () => {
    bridge.activeFault = "ipc_deadlock";
    const res = await mcpClient.callTool({
      name: "qnx_detect_anomalies",
      arguments: { question: "Why did brake_ctrl miss deadlines?" }
    });
    expect(res.isError).toBeFalsy();
    const data = parseJsonBlock(res);
    expect(data.anomalyCount).toBe(1);
    expect(data.deadlockCount).toBe(1);
    expect(bridge.lastDiagnoseQuestion).toBe("Why did brake_ctrl miss deadlines?");
    expect((data.diagnosis as DiagnosisResult).engine).toBe("deterministic");
    expect((data.diagnosis as DiagnosisResult).severity).toBe("critical");

    const noDiagRes = await mcpClient.callTool({
      name: "qnx_detect_anomalies",
      arguments: { include_diagnosis: false }
    });
    const noDiagData = parseJsonBlock(noDiagRes);
    expect(noDiagData.diagnosis).toBeNull();
    expect(noDiagData.fix_patches).toEqual([]);
    expect(noDiagData.evidence_refs).toEqual([]);
  });

  it("3b. qnx_detect_anomalies passes through fix_patches and evidence_refs with ```diff fences", async () => {
    bridge.activeFault = "ipc_deadlock";
    const res = await mcpClient.callTool({ name: "qnx_detect_anomalies", arguments: {} });
    expect(res.isError).toBeFalsy();
    const data = parseJsonBlock(res);
    expect(res.structuredContent).toEqual(data);

    const patches = data.fix_patches as Array<Record<string, unknown>>;
    expect(patches).toHaveLength(2);
    expect(patches[0]).toEqual({
      id: "deadlock-pulse-lidar",
      title: "Replace synchronous back-call to /dev/planner with MsgSendPulse",
      file: "target/demo_rig/lidar_resmgr.c",
      language: "c",
      rationale:
        "A pulse is non-blocking, so lidar_resmgr can no longer wait on planner_node while planner_node waits on it.",
      qnx_apis: ["MsgSendPulse", "TimerTimeout"],
      unified_diff: MOCK_DEADLOCK_DIFF
    });

    const refs = data.evidence_refs as Array<Record<string, unknown>>;
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ pid: 200, tid: 1, chid: 2, coid: 5, state: "REPLY", process_name: "lidar_resmgr" });
    expect(refs[1]).toMatchObject({ pid: 400, tid: null, chid: null });

    // Diagnosis core is kept, without duplicating the patch payload.
    const diagnosis = data.diagnosis as Record<string, unknown>;
    expect(diagnosis.headline).toContain("deadlock");
    expect(diagnosis).not.toHaveProperty("fixPatches");
    expect(diagnosis).not.toHaveProperty("evidenceRefs");

    const text = ((res.content as Array<{ text?: string }>)[0]?.text) ?? "";
    expect(text.match(/```diff\n/g)?.length).toBe(2);
    expect(text).toContain("--- a/target/demo_rig/lidar_resmgr.c");
    expect(text).toContain("+    MsgSendPulse(g_planner_coid, -1, PULSE_CODE_FRAME_READY, 0);");
    expect(text).toContain("QNX APIs: MsgSendPulse, TimerTimeout");
    expect(text).toContain(
      "Server blocked in REPLY on planner channel: lidar_resmgr(pid=200, tid=1, chid=2, coid=5, state=REPLY)"
    );

    // Healthy target: empty patch list, no diff fences.
    bridge.activeFault = "none";
    const healthyRes = await mcpClient.callTool({ name: "qnx_detect_anomalies", arguments: {} });
    const healthyData = parseJsonBlock(healthyRes);
    expect(healthyData.fix_patches).toEqual([]);
    expect(((healthyRes.content as Array<{ text?: string }>)[0]?.text) ?? "").not.toContain("```");

    // Bridge without fixPatches: fall back to recommendedFixC in a ```c fence.
    bridge.activeFault = "cpu_hog";
    const fallbackRes = await mcpClient.callTool({ name: "qnx_detect_anomalies", arguments: {} });
    const fallbackData = parseJsonBlock(fallbackRes);
    expect(fallbackData.fix_patches).toEqual([]);
    const fallbackText = ((fallbackRes.content as Array<{ text?: string }>)[0]?.text) ?? "";
    expect(fallbackText).toContain("```c\nMsgSendPulse(coid, -1, PULSE_CODE_UPDATE, 0);\n```");
    expect(fallbackText).not.toContain("```diff");
  });

  it("4. qnx_inspect_aps_and_rt reports APS saturation and 50Hz RT jitter", async () => {
    bridge.activeFault = "cpu_hog";
    const res = await mcpClient.callTool({ name: "qnx_inspect_aps_and_rt", arguments: {} });
    expect(res.isError).toBeFalsy();
    const data = parseJsonBlock(res);
    expect(data.apsEnabled).toBe(true);
    expect(data.saturatedPartitions).toEqual(["Infotainment"]);
    expect((data.realtimeLoop as Record<string, unknown>).withinHardDeadline).toBe(true);
    expect((data.partitions as unknown[]).length).toBe(4);
  });

  it("5. qnx_get_process_threads filters by pid and process_name and surfaces PI boost", async () => {
    const byName = await mcpClient.callTool({
      name: "qnx_get_process_threads",
      arguments: { process_name: "LIDAR" }
    });
    expect(byName.isError).toBeFalsy();
    const byNameData = parseJsonBlock(byName);
    expect(byNameData.matchedProcessCount).toBe(1);
    const proc = (byNameData.processes as Array<Record<string, unknown>>)[0]!;
    expect(proc.name).toBe("lidar_resmgr");
    const thread = (proc.threads as Array<Record<string, unknown>>)[0]!;
    expect(thread.basePriority).toBe(15);
    expect(thread.effectivePriority).toBe(50);
    expect(thread.priorityInherited).toBe(true);
    expect(thread.piBoostDelta).toBe(35);

    const byPid = await mcpClient.callTool({
      name: "qnx_get_process_threads",
      arguments: { pid: 400 }
    });
    const byPidData = parseJsonBlock(byPid);
    expect(byPidData.matchedProcessCount).toBe(1);
    expect(((byPidData.processes as Array<Record<string, unknown>>)[0]!).name).toBe("brake_ctrl");

    const missing = await mcpClient.callTool({
      name: "qnx_get_process_threads",
      arguments: { process_name: "nonexistent_daemon" }
    });
    const missingData = parseJsonBlock(missing);
    expect(missingData.matchedProcessCount).toBe(0);
    expect((missingData.availableProcesses as unknown[]).length).toBe(5);
  });

  it("6. qnx_capture_trace_burst captures tracelogger burst with custom duration_ms", async () => {
    const res = await mcpClient.callTool({
      name: "qnx_capture_trace_burst",
      arguments: { duration_ms: 1500 }
    });
    expect(res.isError).toBeFalsy();
    const data = parseJsonBlock(res);
    expect(bridge.lastTraceDurationMs).toBe(1500);
    expect(data.ok).toBe(true);
    const trace = data.trace as TraceSummaryMessage;
    expect(trace.duration_ms).toBe(1500);
    expect(trace.ipc_calls.msg_sendv).toBe(1120);
    expect(trace.top_talkers.length).toBe(2);
  });

  it("7. qnx_run_chaos_experiment injects chaos scenario with optional delay_ms", async () => {
    const res = await mcpClient.callTool({
      name: "qnx_run_chaos_experiment",
      arguments: { scenario: "stall_reply", delay_ms: 350 }
    });
    expect(res.isError).toBeFalsy();
    const data = parseJsonBlock(res);
    expect(data.ok).toBe(true);
    expect(bridge.activeFault).toBe("stall_reply");
    expect(bridge.lastDelayMs).toBe(350);
    expect((data.observedState as Record<string, unknown>).activeFault).toBe("stall_reply");
    expect((data.observedState as Record<string, unknown>).anomalyCount).toBe(1);
  });

  it("8. qnx_clear_fault_and_verify polls until anomalies clear and outputs before/after/delta recovery proof", async () => {
    bridge.activeFault = "ipc_deadlock";
    // Simulate QNX target taking 1 telemetry tick to settle after fault clear
    bridge.clearSettlePollsRemaining = 1;

    const res = await mcpClient.callTool({
      name: "qnx_clear_fault_and_verify",
      arguments: { verify_wait_ms: 800 }
    });
    expect(res.isError).toBeFalsy();
    const data = parseJsonBlock(res);

    expect(data.cleared).toBe(true);
    expect(data.verified).toBe(true);
    expect(data.polls).toBe(2);
    expect(data.checks).toEqual({
      faultCleared: true,
      anomaliesCleared: true,
      deadlocksCleared: true,
      brakeLatencyRecovered: true
    });
    expect(data.before).toMatchObject({
      fault: "ipc_deadlock",
      activeFault: "ipc_deadlock",
      brakeLastUs: 28_400,
      brakeLastLatencyUs: 28_400,
      brakeP99Us: 31_200,
      deadlockCount: 1,
      anomalyCount: 1
    });
    expect(data.after).toMatchObject({
      fault: "none",
      activeFault: "none",
      brakeLastUs: 420,
      brakeLastLatencyUs: 420,
      brakeP99Us: 610,
      deadlockCount: 0,
      anomalyCount: 0
    });
    expect(data.delta).toEqual({
      latencyReductionPct: 98.0,
      p99LatencyReductionPct: 98.0,
      lastLatencyReductionPct: 98.5,
      deadlocksResolved: 1,
      anomaliesResolved: 1,
      apsProtected: true
    });
  });

  it("8b. qnx_clear_fault_and_verify reports verified=false and zero resolved delta when fault fails to recover", async () => {
    bridge.activeFault = "ipc_deadlock";
    bridge.refuseClearRecovery = true;

    const res = await mcpClient.callTool({
      name: "qnx_clear_fault_and_verify",
      arguments: { verify_wait_ms: 200 }
    });
    expect(res.isError).toBeFalsy();
    const data = parseJsonBlock(res);

    expect(data.cleared).toBe(true);
    expect(data.verified).toBe(false);
    expect(data.checks).toEqual({
      faultCleared: false,
      anomaliesCleared: false,
      deadlocksCleared: false,
      brakeLatencyRecovered: false
    });
    expect(data.delta).toEqual({
      latencyReductionPct: 0,
      p99LatencyReductionPct: 0,
      lastLatencyReductionPct: 0,
      deadlocksResolved: 0,
      anomaliesResolved: 0,
      apsProtected: true
    });
    expect((data.remainingAnomalies as unknown[]).length).toBe(1);
  });

  it("8c. qnx_clear_fault_and_verify enforces latency_threshold_us boundaries and APS protection delta", async () => {
    // Exact boundary: healthy brake_last_latency_us is 420us -> threshold=420 passes
    bridge.activeFault = "cpu_hog";
    const exactRes = await mcpClient.callTool({
      name: "qnx_clear_fault_and_verify",
      arguments: { verify_wait_ms: 200, latency_threshold_us: 420 }
    });
    expect(exactRes.isError).toBeFalsy();
    const exactData = parseJsonBlock(exactRes);
    expect(exactData.verified).toBe(true);
    expect((exactData.checks as Record<string, unknown>).brakeLatencyRecovered).toBe(true);
    expect((exactData.delta as Record<string, unknown>).anomaliesResolved).toBe(1);
    expect((exactData.delta as Record<string, unknown>).apsProtected).toBe(true);

    // Stricter than recovered latency (420us > 300us) -> fails brakeLatencyRecovered & verified
    bridge.activeFault = "stall_reply";
    const strictRes = await mcpClient.callTool({
      name: "qnx_clear_fault_and_verify",
      arguments: { verify_wait_ms: 200, latency_threshold_us: 300 }
    });
    expect(strictRes.isError).toBeFalsy();
    const strictData = parseJsonBlock(strictRes);
    expect(strictData.verified).toBe(false);
    expect(strictData.checks).toEqual({
      faultCleared: true,
      anomaliesCleared: true,
      deadlocksCleared: true,
      brakeLatencyRecovered: false
    });
    expect((strictData.delta as Record<string, unknown>).latencyReductionPct).toBeGreaterThan(95);
    expect((strictData.delta as Record<string, unknown>).anomaliesResolved).toBe(1);
  });

  it("9. qnx_export_incident_report returns markdown and forwards history_index + question", async () => {
    bridge.activeFault = "prio_inversion";
    const res = await mcpClient.callTool({
      name: "qnx_export_incident_report",
      arguments: { history_index: 7, question: "Why did brake_ctrl miss its deadline?" }
    });
    expect(res.isError).toBeFalsy();
    const data = parseJsonBlock(res);
    expect(res.structuredContent).toEqual(data);
    expect(bridge.lastIncidentReportBody).toEqual({
      historyIndex: 7,
      question: "Why did brake_ctrl miss its deadline?"
    });
    expect(data).toMatchObject({
      title: "QNX 8.0 incident: prio_inversion",
      severity: "critical",
      filename: "qnxlens-incident-prio_inversion-2026-12-07T18-40-00Z.md",
      generated_at: "2026-12-07T18:40:00.000Z",
      history_index: 7
    });
    expect(data).not.toHaveProperty("saved_to");
    expect(data.markdown as string).toContain("## Proposed fix");
    expect(data.markdown as string).toContain("| History index | 7 |");
    const text = ((res.content as Array<{ text?: string }>)[0]?.text) ?? "";
    expect(text).toContain("Incident report [CRITICAL]");
    expect(text).toContain("```diff");

    // Latest frame: no historyIndex sent.
    await mcpClient.callTool({ name: "qnx_export_incident_report", arguments: {} });
    expect(bridge.lastIncidentReportBody).toEqual({});
  });

  it("9b. qnx_export_incident_report writes save_path inside the OS temp directory", async () => {
    bridge.activeFault = "ipc_deadlock";
    const dir = await mkdtemp(path.join(os.tmpdir(), "qnxlens-mcp-test-"));
    try {
      const target = path.join(dir, "reports", "nested", "incident.md");
      const res = await mcpClient.callTool({
        name: "qnx_export_incident_report",
        arguments: { save_path: target }
      });
      expect(res.isError).toBeFalsy();
      const data = parseJsonBlock(res);
      expect(data.saved_to).toBe(target);
      const written = await readFile(target, "utf8");
      expect(written).toBe(data.markdown);
      expect(written).toContain("# QNX 8.0 incident: ipc_deadlock");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("9c. qnx_export_incident_report refuses save_path outside cwd/tmpdir, traversal, and symlink escapes", async () => {
    const callSave = async (savePath: string) => {
      const res = await mcpClient.callTool({
        name: "qnx_export_incident_report",
        arguments: { save_path: savePath }
      });
      expect(res.isError).toBe(true);
      const text = ((res.content as Array<{ text?: string }>)[0]?.text) ?? "";
      expect(text).toContain("save_path refused");
      return text;
    };

    const absoluteOutside = path.join(path.parse(process.cwd()).root, "etc", "qnxlens-incident.md");
    await callSave(absoluteOutside);
    await expect(stat(absoluteOutside)).rejects.toThrow();

    const traversal = path.join("..", "..", "..", "..", "..", "..", "..", "..", "qnxlens-escape.md");
    await callSave(traversal);

    // Refused paths never reach the Bridge.
    expect(bridge.lastIncidentReportBody).toBeUndefined();

    const dir = await mkdtemp(path.join(os.tmpdir(), "qnxlens-mcp-link-"));
    try {
      // Directory symlink inside tmpdir that points outside every allowed root.
      const outsideDir = path.join(path.parse(process.cwd()).root, "etc");
      await symlink(outsideDir, path.join(dir, "escape"));
      await callSave(path.join(dir, "escape", "incident.md"));

      // Existing file symlink is refused even when it points inside tmpdir.
      const realFile = path.join(dir, "real.md");
      await writeFileFs(realFile, "keep", "utf8");
      await symlink(realFile, path.join(dir, "link.md"));
      const linkText = await callSave(path.join(dir, "link.md"));
      expect(linkText).toContain("symbolic link");
      expect(await readFile(realFile, "utf8")).toBe("keep");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(bridge.lastIncidentReportBody).toBeUndefined();
  });

  it("9d. qnx_export_incident_report surfaces Bridge 503 when no telemetry exists yet", async () => {
    bridge.forceErrorStatus = 503;
    const res = await mcpClient.callTool({ name: "qnx_export_incident_report", arguments: {} });
    expect(res.isError).toBe(true);
    const text = ((res.content as Array<{ text?: string }>)[0]?.text) ?? "";
    expect(text).toContain("BRIDGE_HTTP_ERROR");
    expect(text).toContain("503");
  });

  it("validates Zod input schemas and rejects invalid parameters", async () => {
    const invalidHistoryIndex = await mcpClient.callTool({
      name: "qnx_export_incident_report",
      arguments: { history_index: -1 }
    });
    expect(invalidHistoryIndex.isError).toBe(true);

    const invalidSavePath = await mcpClient.callTool({
      name: "qnx_export_incident_report",
      arguments: { save_path: "" }
    });
    expect(invalidSavePath.isError).toBe(true);
    const invalidScenario = await mcpClient.callTool({
      name: "qnx_run_chaos_experiment",
      arguments: { scenario: "kernel_panic" }
    });
    expect(invalidScenario.isError).toBe(true);

    const invalidDuration = await mcpClient.callTool({
      name: "qnx_capture_trace_burst",
      arguments: { duration_ms: 50 }
    });
    expect(invalidDuration.isError).toBe(true);

    const invalidDurationMax = await mcpClient.callTool({
      name: "qnx_capture_trace_burst",
      arguments: { duration_ms: 9999 }
    });
    expect(invalidDurationMax.isError).toBe(true);

    const invalidPid = await mcpClient.callTool({
      name: "qnx_get_process_threads",
      arguments: { pid: -5 }
    });
    expect(invalidPid.isError).toBe(true);

    const invalidVerifyWait = await mcpClient.callTool({
      name: "qnx_clear_fault_and_verify",
      arguments: { verify_wait_ms: 10 }
    });
    expect(invalidVerifyWait.isError).toBe(true);

    const invalidThresholdZero = await mcpClient.callTool({
      name: "qnx_clear_fault_and_verify",
      arguments: { latency_threshold_us: 0 }
    });
    expect(invalidThresholdZero.isError).toBe(true);

    const invalidThresholdOverDeadline = await mcpClient.callTool({
      name: "qnx_clear_fault_and_verify",
      arguments: { latency_threshold_us: 25_000 }
    });
    expect(invalidThresholdOverDeadline.isError).toBe(true);
  });

  it("surfaces clean actionable errors on Bridge HTTP failure or unreachable Bridge", async () => {
    bridge.forceErrorStatus = 503;
    const httpErr = await mcpClient.callTool({
      name: "qnx_get_system_overview",
      arguments: {}
    });
    expect(httpErr.isError).toBe(true);
    const httpErrText = ((httpErr.content as Array<{ text?: string }>)[0]?.text) ?? "";
    expect(httpErrText).toContain("BRIDGE_HTTP_ERROR");
    expect(httpErrText).toContain("503");

    // Test unreachable Bridge client directly + through MCP server
    const deadClient = new QnxBridgeClient({ baseUrl: "http://127.0.0.1:1", timeoutMs: 1000 });
    await expect(deadClient.getHealth()).rejects.toThrow(BridgeClientError);
    try {
      await deadClient.getState();
    } catch (err) {
      expect(err).toBeInstanceOf(BridgeClientError);
      expect((err as BridgeClientError).code).toBe("BRIDGE_UNREACHABLE");
      expect((err as BridgeClientError).message).toContain("QNX_LENS_BRIDGE_URL");
    }

    const deadServer = createQnxLensMcpServer(deadClient);
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    const deadMcpClient = new Client({ name: "dead-test", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([deadServer.connect(sT), deadMcpClient.connect(cT)]);
    try {
      const unreachableRes = await deadMcpClient.callTool({
        name: "qnx_get_system_overview",
        arguments: {}
      });
      expect(unreachableRes.isError).toBe(true);
      const errText = ((unreachableRes.content as Array<{ text?: string }>)[0]?.text) ?? "";
      expect(errText).toContain("BRIDGE_UNREACHABLE");
      expect(errText).toContain("Start the Bridge");
    } finally {
      await deadMcpClient.close();
      await deadServer.close();
    }
  });

  it("QnxBridgeClient supports health, latest trace, and recordings endpoints", async () => {
    const client = new QnxBridgeClient({ baseUrl: bridge.url });
    const health = await client.getHealth();
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("mock");

    const recordings = await client.getRecordings();
    expect(recordings.files).toContain("qnx8_ipc_deadlock.qnxlens.ndjson");

    expect(await client.getLatestTrace()).toBeNull();
    await client.captureTrace(500);
    const latest = await client.getLatestTrace();
    expect(latest?.duration_ms).toBe(500);
  });
});

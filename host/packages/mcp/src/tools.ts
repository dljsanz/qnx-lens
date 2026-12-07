import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  DiagnosisResult,
  EnrichedTelemetry,
  EvidenceRef,
  FixPatch,
  ProcessInfo
} from "@qnx-lens/shared";
import { z } from "zod";
import { BridgeClientError, QnxBridgeClient } from "./client.js";

export const TOOL_NAMES = [
  "qnx_get_system_overview",
  "qnx_get_ipc_graph",
  "qnx_detect_anomalies",
  "qnx_inspect_aps_and_rt",
  "qnx_get_process_threads",
  "qnx_capture_trace_burst",
  "qnx_run_chaos_experiment",
  "qnx_clear_fault_and_verify",
  "qnx_export_incident_report"
] as const;

export type QnxToolName = (typeof TOOL_NAMES)[number];

export const ChaosScenarioSchema = z.enum([
  "stall_reply",
  "ipc_deadlock",
  "prio_inversion",
  "cpu_hog"
]);

export type ChaosScenario = z.infer<typeof ChaosScenarioSchema>;

export interface RegisterToolsOptions {
  sleep?: (ms: number) => Promise<void>;
  /** Directories `qnx_export_incident_report` may write into. Defaults to [process.cwd(), os.tmpdir()]. */
  allowedSaveRoots?: string[];
}

const HARD_BRAKE_DEADLINE_US = 20_000;
const DEFAULT_VERIFY_WAIT_MS = 800;
const DEFAULT_RECOVERY_LATENCY_US = 2_000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function okResult(summary: string, payload: Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: "text", text: summary },
      { type: "text", text: JSON.stringify(payload, null, 2) }
    ],
    structuredContent: payload
  };
}

function errorResult(error: unknown): CallToolResult {
  if (error instanceof BridgeClientError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `[${error.code}] ${error.message}`
        }
      ]
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `[QNX_LENS_MCP_ERROR] ${message}`
      }
    ]
  };
}

async function runTool(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    return errorResult(err);
  }
}

export function createQnxLensMcpServer(
  client: QnxBridgeClient = new QnxBridgeClient(),
  options: RegisterToolsOptions = {}
): McpServer {
  const server = new McpServer(
    {
      name: "qnx-lens-mcp",
      version: "1.0.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );
  registerQnxTools(server, client, options);
  return server;
}

export function registerQnxTools(
  server: McpServer,
  client: QnxBridgeClient,
  options: RegisterToolsOptions = {}
): void {
  const sleep = options.sleep ?? defaultSleep;

  // 1. qnx_get_system_overview
  server.registerTool(
    "qnx_get_system_overview",
    {
      title: "QNX System Overview",
      description:
        "Get a live real-time overview of the QNX 8.0 target: host capabilities (arch, kernel, CPUs, APS, procfs scope), Bridge connection mode, process/thread counts, active chaos fault, 50Hz safety brake loop latency/deadline metrics, Priority Inheritance activity, and anomaly counts.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () =>
      runTool(async () => {
        const state = await client.getState();
        const { snapshot, connection, graph, piEvents, anomalies } = state;
        const totalThreads = snapshot.processes.reduce(
          (sum, proc) => sum + proc.threads.length,
          0
        );
        const blockedIpcThreads = snapshot.processes.reduce(
          (sum, proc) =>
            sum +
            proc.threads.filter((t) => t.state === "SEND" || t.state === "REPLY").length,
          0
        );
        const criticalCount = anomalies.filter((a) => a.severity === "critical").length;
        const warningCount = anomalies.filter((a) => a.severity === "warning").length;

        const payload: Record<string, unknown> = {
          bridgeUrl: client.baseUrl,
          connection,
          seq: snapshot.seq,
          timestampNs: snapshot.ts_ns,
          host: snapshot.host,
          counts: {
            processes: snapshot.processes.length,
            threads: totalThreads,
            blockedIpcThreads,
            apsPartitions: snapshot.aps.length,
            ipcEdges: graph.edges.length,
            activePiEvents: piEvents.length,
            deadlockCycles: graph.deadlocks.length,
            anomaliesTotal: anomalies.length,
            criticalAnomalies: criticalCount,
            warningAnomalies: warningCount
          },
          rigMetrics: snapshot.rig_metrics,
          anomalies: anomalies.map((a) => ({
            id: a.id,
            kind: a.kind,
            severity: a.severity,
            title: a.title
          }))
        };

        const healthStatus =
          criticalCount > 0 ? "CRITICAL" : warningCount > 0 ? "WARNING" : "HEALTHY";

        const summary = [
          `QNX-Lens Overview [${healthStatus}] — mode=${connection.mode} connected=${connection.connected} target=${connection.targetAddr}`,
          `Host: QNX ${snapshot.host.qnx_ver} (${snapshot.host.arch}, ${snapshot.host.kernel}, ${snapshot.host.cpus} CPUs, APS=${snapshot.host.aps_enabled ? "enabled" : "disabled"}, procfs=${snapshot.host.procfs_scope})`,
          `Workload: ${snapshot.processes.length} processes, ${totalThreads} threads (${blockedIpcThreads} IPC-blocked), active_fault=${snapshot.rig_metrics.active_fault}`,
          `Safety Brake Loop: ${snapshot.rig_metrics.brake_loop_hz}Hz | last=${snapshot.rig_metrics.brake_last_latency_us}us | p99=${snapshot.rig_metrics.brake_p99_us}us | deadline_misses=${snapshot.rig_metrics.deadline_misses}`,
          `Microkernel Signals: ${piEvents.length} PI boosts, ${graph.deadlocks.length} deadlock cycles, ${anomalies.length} anomalies (${criticalCount} critical, ${warningCount} warning)`
        ].join("\n");

        return okResult(summary, payload);
      })
  );

  // 2. qnx_get_ipc_graph
  server.registerTool(
    "qnx_get_ipc_graph",
    {
      title: "QNX IPC Wait-For Graph",
      description:
        "Inspect the live QNX 8.0 synchronous IPC Wait-For dependency graph (MsgSendv/MsgReceivev/MsgReplyv), including process nodes, SEND/REPLY blocked edges with chid/coid, active Priority Inheritance boosts (priority > real_priority), and detected deadlock cycles.",
      inputSchema: {
        only_blocked: z
          .boolean()
          .optional()
          .describe(
            "When true, return only nodes that participate in active IPC wait edges or deadlock cycles."
          )
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      runTool(async () => {
        const state = await client.getState();
        const onlyBlocked = args.only_blocked ?? false;

        let nodes = state.graph.nodes;
        if (onlyBlocked) {
          const activePids = new Set<number>();
          for (const edge of state.graph.edges) {
            activePids.add(edge.fromPid);
            activePids.add(edge.toPid);
          }
          for (const cycle of state.graph.deadlocks) {
            for (const pid of cycle.pids) {
              activePids.add(pid);
            }
          }
          nodes = nodes.filter((n) => activePids.has(n.pid));
        }

        const payload: Record<string, unknown> = {
          seq: state.snapshot.seq,
          activeFault: state.snapshot.rig_metrics.active_fault,
          onlyBlocked,
          nodeCount: nodes.length,
          edgeCount: state.graph.edges.length,
          deadlockCount: state.graph.deadlocks.length,
          piEventCount: state.piEvents.length,
          nodes,
          edges: state.graph.edges,
          deadlocks: state.graph.deadlocks,
          piEvents: state.piEvents
        };

        const edgeLines = state.graph.edges.map(
          (e) =>
            `  - ${e.fromName}(pid=${e.fromPid},tid=${e.fromTid},prio=${e.clientPrio}) --[${e.state} chid=${e.chid}]--> ${e.toName}(pid=${e.toPid},base=${e.serverBasePrio}->eff=${e.serverEffectivePrio}${e.priorityInherited ? " PI↑" : ""}${e.inDeadlock ? " DEADLOCK" : ""})`
        );
        const deadlockLines = state.graph.deadlocks.map(
          (d, idx) => `  - Cycle #${idx + 1}: ${d.names.join(" -> ")} -> ${d.names[0] ?? ""}`
        );

        const summary = [
          `QNX IPC Wait-For Graph (seq=${state.snapshot.seq}, active_fault=${state.snapshot.rig_metrics.active_fault}): ${nodes.length} nodes, ${state.graph.edges.length} edges, ${state.piEvents.length} PI events, ${state.graph.deadlocks.length} deadlock cycles.`,
          ...(deadlockLines.length > 0 ? ["Deadlock Cycles:", ...deadlockLines] : []),
          ...(edgeLines.length > 0 ? ["Active Wait-For Edges:", ...edgeLines] : ["No active IPC wait edges."])
        ].join("\n");

        return okResult(summary, payload);
      })
  );

  // 3. qnx_detect_anomalies
  server.registerTool(
    "qnx_detect_anomalies",
    {
      title: "Detect QNX Microkernel Anomalies",
      description:
        "Detect live QNX 8.0 microkernel anomalies (IPC_DEADLOCK, PRIORITY_INVERSION, RESMGR_STALL, APS_SATURATION, DEADLINE_MISS) and active Priority Inheritance events. With diagnosis enabled, also returns the Bridge root cause, evidence references (pid/tid/chid/coid/state), and applyable unified-diff fix patches against the target C sources.",
      inputSchema: {
        include_diagnosis: z
          .boolean()
          .optional()
          .describe("Include automated Bridge root-cause diagnosis (/api/diagnose). Defaults to true."),
        question: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe("Optional focused diagnostic question passed to /api/diagnose.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      runTool(async () => {
        const includeDiagnosis = args.include_diagnosis ?? true;
        const anomalyData = await client.getAnomalies();

        let diagnosis: DiagnosisResult | null = null;
        let diagnosisError: string | undefined;
        if (includeDiagnosis) {
          try {
            diagnosis = await client.diagnose(args.question);
          } catch (err) {
            diagnosisError = err instanceof Error ? err.message : String(err);
          }
        }

        const fixPatches: FixPatch[] = diagnosis?.fixPatches ?? [];
        const evidenceRefs: EvidenceRef[] = diagnosis?.evidenceRefs ?? [];
        const diagnosisCore = diagnosis ? stripDiagnosisExtras(diagnosis) : null;

        const fix_patches = fixPatches.map((p) => ({
          id: p.id,
          title: p.title,
          file: p.file,
          language: p.language,
          rationale: p.rationale,
          qnx_apis: p.qnxApis ?? [],
          unified_diff: p.unifiedDiff
        }));
        const evidence_refs = evidenceRefs.map((r) => ({
          label: r.label,
          pid: r.pid,
          tid: r.tid ?? null,
          chid: r.chid ?? null,
          coid: r.coid ?? null,
          process_name: r.processName ?? null,
          state: r.state ?? null
        }));

        const payload: Record<string, unknown> = {
          anomalyCount: anomalyData.anomalies.length,
          deadlockCount: anomalyData.deadlocks.length,
          piEventCount: anomalyData.piEvents.length,
          anomalies: anomalyData.anomalies,
          deadlocks: anomalyData.deadlocks,
          piEvents: anomalyData.piEvents,
          diagnosis: diagnosisCore,
          evidence_refs,
          fix_patches,
          ...(diagnosisError ? { diagnosisError } : {})
        };

        const lines: string[] = [
          `QNX Anomaly Report: ${anomalyData.anomalies.length} anomalies, ${anomalyData.deadlocks.length} deadlocks, ${anomalyData.piEvents.length} active PI boosts.`
        ];

        for (const anomaly of anomalyData.anomalies) {
          lines.push(
            `  - [${anomaly.severity.toUpperCase()}] ${anomaly.kind}: ${anomaly.title} (${anomaly.involvedNames.join(", ")}) — ${anomaly.summary}`
          );
        }

        if (diagnosis) {
          lines.push(
            `Diagnosis (${diagnosis.engine}, severity=${diagnosis.severity}): ${diagnosis.headline}`,
            `Root Cause: ${diagnosis.rootCause}`
          );
          if (evidenceRefs.length > 0) {
            lines.push("Evidence:");
            for (const ref of evidenceRefs) {
              lines.push(`  - ${formatEvidenceRef(ref)}`);
            }
          }
          if (fixPatches.length > 0) {
            lines.push("", `Proposed fixes (${fixPatches.length}):`);
            fixPatches.forEach((patch, idx) => {
              lines.push(
                "",
                `${idx + 1}. ${patch.title} — ${patch.file}`,
                `Rationale: ${patch.rationale}`,
                ...(patch.qnxApis && patch.qnxApis.length > 0
                  ? [`QNX APIs: ${patch.qnxApis.join(", ")}`]
                  : []),
                "```diff",
                patch.unifiedDiff.replace(/\s+$/, ""),
                "```"
              );
            });
          } else if (diagnosis.severity !== "healthy" && diagnosis.recommendedFixC?.trim()) {
            lines.push(
              "",
              "Recommended fix (C):",
              "```c",
              diagnosis.recommendedFixC.replace(/\s+$/, ""),
              "```"
            );
          }
        } else if (diagnosisError) {
          lines.push(`Diagnosis unavailable: ${diagnosisError}`);
        }

        return okResult(lines.join("\n"), payload);
      })
  );

  // 4. qnx_inspect_aps_and_rt
  server.registerTool(
    "qnx_inspect_aps_and_rt",
    {
      title: "Inspect QNX APS Partitions & Real-Time Jitter",
      description:
        "Inspect QNX 8.0 Adaptive Partitioning Scheduler (APS) CPU budgets, actual usage, critical budget burn, bankruptcies, per-process CPU shares, and 50Hz safety brake loop jitter/deadline telemetry.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () =>
      runTool(async () => {
        const [aps, state] = await Promise.all([client.getAps(), client.getState()]);
        const rig = state.snapshot.rig_metrics;
        const saturatedPartitions = aps.partitions.filter(
          (p) => p.usage_pct >= p.budget_pct * 0.9 || p.bankruptcies > 0
        );
        const recentJitter = state.jitterHistory.slice(-20);

        const payload: Record<string, unknown> = {
          apsEnabled: aps.apsEnabled,
          cpus: state.snapshot.host.cpus,
          activeFault: rig.active_fault,
          partitions: aps.partitions,
          saturatedPartitions: saturatedPartitions.map((p) => p.name),
          processCpu: aps.processCpu,
          realtimeLoop: {
            brakeLoopHz: rig.brake_loop_hz,
            hardDeadlineUs: HARD_BRAKE_DEADLINE_US,
            lastLatencyUs: rig.brake_last_latency_us,
            p50Us: rig.brake_p50_us ?? null,
            p99Us: rig.brake_p99_us,
            deadlineMisses: rig.deadline_misses,
            withinHardDeadline:
              rig.brake_last_latency_us <= HARD_BRAKE_DEADLINE_US &&
              rig.brake_p99_us <= HARD_BRAKE_DEADLINE_US
          },
          recentJitterSamples: recentJitter
        };

        const partitionLines = aps.partitions.map(
          (p) =>
            `  - [${p.id}] ${p.name}: usage=${p.usage_pct.toFixed(1)}% / budget=${p.budget_pct.toFixed(1)}% (bankruptcies=${p.bankruptcies}, critical_used_ns=${p.critical_used_ns})`
        );

        const summary = [
          `QNX APS & Real-Time Telemetry — APS=${aps.apsEnabled ? "ENABLED" : "DISABLED (POSIX RT priority scheduling)"}, CPUs=${state.snapshot.host.cpus}, active_fault=${rig.active_fault}`,
          `Safety Brake Loop (50Hz, deadline=${HARD_BRAKE_DEADLINE_US}us): last=${rig.brake_last_latency_us}us, p99=${rig.brake_p99_us}us, misses=${rig.deadline_misses}`,
          ...(partitionLines.length > 0
            ? ["APS Partitions:", ...partitionLines]
            : ["No APS partitions reported."]),
          ...(saturatedPartitions.length > 0
            ? [`Saturated/Bankrupt Partitions: ${saturatedPartitions.map((p) => p.name).join(", ")}`]
            : ["All APS partitions within budget."])
        ].join("\n");

        return okResult(summary, payload);
      })
  );

  // 5. qnx_get_process_threads
  server.registerTool(
    "qnx_get_process_threads",
    {
      title: "Inspect QNX Process Threads",
      description:
        "Inspect QNX 8.0 /proc/<pid>/as thread scheduling states, policies, base vs effective priorities (Priority Inheritance), CPU core, channels, and exact IPC/sync blocked targets. Filter by pid and/or process_name (case-insensitive substring), or omit both to inspect all processes.",
      inputSchema: {
        pid: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Exact QNX process ID (PID) to filter by."),
        process_name: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            "Case-insensitive process name or substring filter (e.g., 'lidar_resmgr', 'brake_ctrl')."
          )
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      runTool(async () => {
        const state = await client.getState();
        const nameFilter = args.process_name?.trim().toLowerCase();

        const matched: ProcessInfo[] = state.snapshot.processes.filter((proc) => {
          if (args.pid !== undefined && proc.pid !== args.pid) {
            return false;
          }
          if (nameFilter && !proc.name.toLowerCase().includes(nameFilter)) {
            return false;
          }
          return true;
        });

        const enrichedProcesses = matched.map((proc) => ({
          pid: proc.pid,
          ppid: proc.ppid,
          name: proc.name,
          role: proc.role,
          resmgrPath: proc.resmgr_path ?? null,
          apsPartitionId: proc.aps_partition_id ?? null,
          channels: proc.channels,
          threads: proc.threads.map((t) => ({
            tid: t.tid,
            name: t.name ?? `tid-${t.tid}`,
            state: t.state,
            policy: t.policy,
            basePriority: t.real_priority,
            effectivePriority: t.priority,
            priorityInherited: t.priority > t.real_priority,
            piBoostDelta: Math.max(0, t.priority - t.real_priority),
            lastCpu: t.last_cpu,
            sutimeNs: t.sutime_ns,
            blocked: t.blocked
          }))
        }));

        const totalThreads = enrichedProcesses.reduce((sum, p) => sum + p.threads.length, 0);
        const availableProcesses = state.snapshot.processes.map((p) => ({
          pid: p.pid,
          name: p.name,
          role: p.role
        }));

        const payload: Record<string, unknown> = {
          seq: state.snapshot.seq,
          filter: {
            pid: args.pid ?? null,
            process_name: args.process_name ?? null
          },
          matchedProcessCount: enrichedProcesses.length,
          matchedThreadCount: totalThreads,
          processes: enrichedProcesses,
          ...(enrichedProcesses.length === 0 ? { availableProcesses } : {})
        };

        if (enrichedProcesses.length === 0) {
          const availList = availableProcesses.map((p) => `${p.name}(pid=${p.pid})`).join(", ");
          return okResult(
            `No QNX process matched filter (pid=${args.pid ?? "any"}, process_name=${args.process_name ?? "any"}). Available processes: ${availList}`,
            payload
          );
        }

        const lines: string[] = [
          `Matched ${enrichedProcesses.length} QNX process(es), ${totalThreads} thread(s) (seq=${state.snapshot.seq}):`
        ];
        for (const proc of enrichedProcesses) {
          lines.push(
            `  - ${proc.name} (pid=${proc.pid}, role=${proc.role}${proc.resmgrPath ? `, resmgr=${proc.resmgrPath}` : ""}): ${proc.threads.length} threads`
          );
          for (const t of proc.threads) {
            const piTag = t.priorityInherited
              ? ` PI↑(${t.basePriority}->${t.effectivePriority})`
              : ` prio=${t.effectivePriority}`;
            const blockTag =
              t.blocked.kind !== "none"
                ? ` blocked=${t.blocked.kind}(${formatBlockedTarget(t.blocked)})`
                : "";
            lines.push(`      tid=${t.tid} ${t.name}: ${t.state} ${t.policy}${piTag} cpu=${t.lastCpu}${blockTag}`);
          }
        }

        return okResult(lines.join("\n"), payload);
      })
  );

  // 6. qnx_capture_trace_burst
  server.registerTool(
    "qnx_capture_trace_burst",
    {
      title: "Capture QNX Kernel Trace Burst",
      description:
        "Trigger a bounded QNX 8.0 tracelogger kernel instrumentation burst (100–5000 ms) and return event totals, context switches, IPC call counts (MsgSendv/MsgReceivev/MsgReplyv/pulses), IPC latency percentiles (p50/p95/p99/max us), and top IPC talkers.",
      inputSchema: {
        duration_ms: z
          .number()
          .int()
          .min(100)
          .max(5000)
          .optional()
          .describe("Trace capture duration in milliseconds (100 to 5000, default 1000).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      runTool(async () => {
        const durationMs = args.duration_ms ?? 1000;
        const result = await client.captureTrace(durationMs);
        const trace = result.trace;

        const payload: Record<string, unknown> = {
          ok: result.ok,
          requestedDurationMs: durationMs,
          trace
        };

        const topTalkerLines = trace.top_talkers.slice(0, 5).map(
          (t) => `  - ${t.from} -> ${t.to}: ${t.count} calls (avg ${t.avg_us}us)`
        );

        const summary = [
          `Captured QNX tracelogger burst id=${trace.id} (${trace.duration_ms}ms): ${trace.total_events} total events, ${trace.context_switches} context switches.`,
          `IPC Calls: MsgSendv=${trace.ipc_calls.msg_sendv}, MsgReceivev=${trace.ipc_calls.msg_receivev}, MsgReplyv=${trace.ipc_calls.msg_replyv}, Pulses=${trace.ipc_calls.pulses}`,
          `IPC Latency (us): p50=${trace.ipc_latency_us.p50}, p95=${trace.ipc_latency_us.p95}, p99=${trace.ipc_latency_us.p99}, max=${trace.ipc_latency_us.max}`,
          ...(topTalkerLines.length > 0 ? ["Top IPC Talkers:", ...topTalkerLines] : [])
        ].join("\n");

        return okResult(summary, payload);
      })
  );

  // 7. qnx_run_chaos_experiment
  server.registerTool(
    "qnx_run_chaos_experiment",
    {
      title: "Run QNX Chaos Fault Injection Experiment",
      description:
        "Inject a controlled QNX 8.0 microkernel chaos scenario via the /dev/qnxlens Resource Manager control plane: 'stall_reply' (delayed MsgReplyv), 'ipc_deadlock' (2-process SEND/REPLY cycle blocking brake_ctrl), 'prio_inversion' (unmitigated non-PI mutex inversion), or 'cpu_hog' (Infotainment APS saturation test).",
      inputSchema: {
        scenario: ChaosScenarioSchema.describe(
          "Chaos fault scenario to inject: stall_reply | ipc_deadlock | prio_inversion | cpu_hog"
        ),
        delay_ms: z
          .number()
          .int()
          .min(1)
          .max(10000)
          .optional()
          .describe("Optional reply delay in milliseconds (1 to 10000; used by stall_reply).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) =>
      runTool(async () => {
        const res = await client.injectFault(args.scenario, args.delay_ms);

        let postState: EnrichedTelemetry | null = null;
        try {
          postState = await client.getState();
        } catch {
          postState = null;
        }

        const payload: Record<string, unknown> = {
          ok: res.ok,
          scenario: args.scenario,
          delayMs: args.delay_ms ?? null,
          ack: res.ack ?? null,
          observedState: postState
            ? {
                seq: postState.snapshot.seq,
                activeFault: postState.snapshot.rig_metrics.active_fault,
                brakeLastLatencyUs: postState.snapshot.rig_metrics.brake_last_latency_us,
                brakeP99Us: postState.snapshot.rig_metrics.brake_p99_us,
                anomalyCount: postState.anomalies.length,
                deadlockCount: postState.graph.deadlocks.length,
                anomalyKinds: postState.anomalies.map((a) => a.kind)
              }
            : null
        };

        const ackMsg = res.ack?.message ?? (res.ok ? "injected" : "rejected");
        const stateNote = postState
          ? `Observed state: active_fault=${postState.snapshot.rig_metrics.active_fault}, brake_last=${postState.snapshot.rig_metrics.brake_last_latency_us}us, anomalies=${postState.anomalies.length}, deadlocks=${postState.graph.deadlocks.length}.`
          : "Post-injection state snapshot unavailable; poll qnx_detect_anomalies to inspect impact.";

        const summary = [
          `Chaos experiment '${args.scenario}'${args.delay_ms !== undefined ? ` (delay_ms=${args.delay_ms})` : ""}: ok=${res.ok} (${ackMsg}).`,
          stateNote
        ].join("\n");

        return okResult(summary, payload);
      })
  );

  // 8. qnx_clear_fault_and_verify
  server.registerTool(
    "qnx_clear_fault_and_verify",
    {
      title: "Clear Fault and Verify QNX Recovery",
      description:
        "Clear any active chaos fault on the QNX 8.0 target (/api/fault/clear), wait for the real-time microkernel loop to stabilize, poll /api/state, and verify that active_fault is 'none', anomalies and deadlocks are cleared, and 50Hz safety brake loop latency has recovered.",
      inputSchema: {
        verify_wait_ms: z
          .number()
          .int()
          .min(100)
          .max(15000)
          .optional()
          .describe(
            "Verification window in milliseconds to wait and poll /api/state after clearing the fault (100 to 15000, default 800)."
          ),
        latency_threshold_us: z
          .number()
          .positive()
          .max(HARD_BRAKE_DEADLINE_US)
          .optional()
          .describe(
            "Maximum acceptable brake_last_latency_us in microseconds to verify recovery (default 2000us; hard 50Hz deadline is 20000us)."
          )
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      runTool(async () => {
        const verifyWaitMs = args.verify_wait_ms ?? DEFAULT_VERIFY_WAIT_MS;
        const latencyThresholdUs = args.latency_threshold_us ?? DEFAULT_RECOVERY_LATENCY_US;
        const startedAt = Date.now();

        let beforeState: EnrichedTelemetry | null = null;
        try {
          beforeState = await client.getState();
        } catch {
          beforeState = null;
        }

        const clearRes = await client.clearFault();

        const maxPolls = 4;
        const initialWaitMs = Math.min(verifyWaitMs, Math.max(50, Math.floor(verifyWaitMs / 2)));
        let waitedMs = 0;
        let polls = 0;
        let latestState: EnrichedTelemetry | null = null;
        let checks = {
          faultCleared: false,
          anomaliesCleared: false,
          deadlocksCleared: false,
          brakeLatencyRecovered: false
        };
        let verified = false;

        await sleep(initialWaitMs);
        waitedMs += initialWaitMs;

        for (let attempt = 1; attempt <= maxPolls; attempt++) {
          polls = attempt;
          latestState = await client.getState();
          checks = evaluateRecovery(latestState, latencyThresholdUs);
          verified =
            Boolean(clearRes.ok) &&
            checks.faultCleared &&
            checks.anomaliesCleared &&
            checks.deadlocksCleared &&
            checks.brakeLatencyRecovered;

          if (verified || attempt === maxPolls || waitedMs >= verifyWaitMs) {
            break;
          }

          const remainingPolls = maxPolls - attempt;
          const remainingBudget = Math.max(0, verifyWaitMs - waitedMs);
          const stepWaitMs = Math.min(
            remainingBudget,
            Math.max(25, Math.ceil(remainingBudget / remainingPolls))
          );
          if (stepWaitMs > 0) {
            await sleep(stepWaitMs);
            waitedMs += stepWaitMs;
          }
        }

        const elapsedMs = Date.now() - startedAt;
        const after = latestState
          ? {
              seq: latestState.snapshot.seq,
              fault: latestState.snapshot.rig_metrics.active_fault,
              activeFault: latestState.snapshot.rig_metrics.active_fault,
              anomalyCount: latestState.anomalies.length,
              deadlockCount: latestState.graph.deadlocks.length,
              brakeLastUs: latestState.snapshot.rig_metrics.brake_last_latency_us,
              brakeLastLatencyUs: latestState.snapshot.rig_metrics.brake_last_latency_us,
              brakeP99Us: latestState.snapshot.rig_metrics.brake_p99_us,
              deadlineMisses: latestState.snapshot.rig_metrics.deadline_misses
            }
          : null;

        const before = beforeState
          ? {
              seq: beforeState.snapshot.seq,
              fault: beforeState.snapshot.rig_metrics.active_fault,
              activeFault: beforeState.snapshot.rig_metrics.active_fault,
              anomalyCount: beforeState.anomalies.length,
              deadlockCount: beforeState.graph.deadlocks.length,
              brakeLastUs: beforeState.snapshot.rig_metrics.brake_last_latency_us,
              brakeLastLatencyUs: beforeState.snapshot.rig_metrics.brake_last_latency_us,
              brakeP99Us: beforeState.snapshot.rig_metrics.brake_p99_us
            }
          : null;

        const p99LatencyReductionPct =
          before && after ? computeReductionPct(before.brakeP99Us, after.brakeP99Us) : null;
        const lastLatencyReductionPct =
          before && after ? computeReductionPct(before.brakeLastUs, after.brakeLastUs) : null;
        const latencyReductionPct =
          p99LatencyReductionPct !== null ? p99LatencyReductionPct : lastLatencyReductionPct;

        const delta =
          before && after
            ? {
                latencyReductionPct,
                p99LatencyReductionPct,
                lastLatencyReductionPct,
                deadlocksResolved: Math.max(0, before.deadlockCount - after.deadlockCount),
                anomaliesResolved: Math.max(0, before.anomalyCount - after.anomalyCount),
                apsProtected:
                  (beforeState ? isApsSafetyProtected(beforeState) : true) &&
                  (latestState ? isApsSafetyProtected(latestState) : false)
              }
            : null;

        const payload: Record<string, unknown> = {
          cleared: clearRes.ok,
          verified,
          ack: clearRes.ack ?? null,
          verifyWaitMs,
          latencyThresholdUs,
          polls,
          waitedMs,
          elapsedMs,
          checks,
          before,
          after,
          delta,
          remainingAnomalies: latestState?.anomalies ?? []
        };

        const statusLabel = verified ? "VERIFIED RECOVERED" : "NOT FULLY RECOVERED";
        const beforeStr = before
          ? `Before: fault=${before.fault}, anomalies=${before.anomalyCount}, deadlocks=${before.deadlockCount}, brake_last=${before.brakeLastUs}us, p99=${before.brakeP99Us}us`
          : "Before: unavailable";
        const afterStr = after
          ? `After (${polls} poll(s), ${waitedMs}ms wait): fault=${after.fault}, anomalies=${after.anomalyCount}, deadlocks=${after.deadlockCount}, brake_last=${after.brakeLastUs}us (threshold <=${latencyThresholdUs}us), p99=${after.brakeP99Us}us`
          : "After: unavailable";
        const deltaStr = delta
          ? `Delta: latencyReductionPct=${delta.latencyReductionPct !== null ? `${delta.latencyReductionPct}%` : "n/a"}, deadlocksResolved=${delta.deadlocksResolved}, anomaliesResolved=${delta.anomaliesResolved}, apsProtected=${delta.apsProtected}`
          : "Delta: unavailable";

        const summary = [
          `Clear Fault & Verify [${statusLabel}] — clear_ok=${clearRes.ok}`,
          beforeStr,
          afterStr,
          deltaStr,
          `Checks: faultCleared=${checks.faultCleared}, anomaliesCleared=${checks.anomaliesCleared}, deadlocksCleared=${checks.deadlocksCleared}, brakeLatencyRecovered=${checks.brakeLatencyRecovered}`
        ].join("\n");

        return okResult(summary, payload);
      })
  );

  // 9. qnx_export_incident_report
  const allowedSaveRoots = options.allowedSaveRoots ?? [process.cwd(), os.tmpdir()];
  server.registerTool(
    "qnx_export_incident_report",
    {
      title: "Export QNX Incident Report",
      description:
        "Generate a GitHub-flavored Markdown incident report for the current (or a historical time-travel) QNX 8.0 telemetry frame: impact on the 50Hz safety loop, root cause, QNX mechanism, evidence, blocked threads, unified-diff fix patches, and a verification checklist. Optionally saves the Markdown to save_path (must be inside the current working directory or the OS temp directory).",
      inputSchema: {
        question: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe("Optional focus question passed to the diagnosis engine."),
        history_index: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Optional history frame index (from the time-travel buffer) to report on instead of the latest frame."),
        save_path: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe(
            "Optional file path to write the Markdown to. Relative paths resolve against the current working directory; paths outside the working directory or the OS temp directory are refused."
          )
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      runTool(async () => {
        // Validate the destination before asking the Bridge, so a refused path costs nothing.
        const targetPath =
          args.save_path !== undefined
            ? await resolveSafeSavePath(args.save_path, allowedSaveRoots)
            : undefined;

        const report = await client.incidentReport({
          historyIndex: args.history_index,
          question: args.question
        });

        let savedTo: string | undefined;
        if (targetPath) {
          await writeFile(targetPath, report.markdown, "utf8");
          savedTo = targetPath;
        }

        const payload: Record<string, unknown> = {
          title: report.title,
          severity: report.severity,
          filename: report.filename,
          generated_at: report.generatedAt,
          history_index: args.history_index ?? null,
          ...(savedTo ? { saved_to: savedTo } : {}),
          markdown: report.markdown
        };

        const summary = [
          `Incident report [${report.severity.toUpperCase()}]: ${report.title}`,
          `Filename: ${report.filename}${savedTo ? ` | Saved to: ${savedTo}` : ""}${args.history_index !== undefined ? ` | History frame: ${args.history_index}` : ""}`,
          "",
          report.markdown
        ].join("\n");

        return okResult(summary, payload);
      })
  );
}

function stripDiagnosisExtras(
  diagnosis: DiagnosisResult
): Omit<DiagnosisResult, "evidenceRefs" | "fixPatches"> {
  const { evidenceRefs: _evidenceRefs, fixPatches: _fixPatches, ...core } = diagnosis;
  return core;
}

function formatEvidenceRef(ref: EvidenceRef): string {
  const parts: string[] = [`pid=${ref.pid}`];
  if (ref.tid !== undefined) parts.push(`tid=${ref.tid}`);
  if (ref.chid !== undefined) parts.push(`chid=${ref.chid}`);
  if (ref.coid !== undefined) parts.push(`coid=${ref.coid}`);
  if (ref.state) parts.push(`state=${ref.state}`);
  return `${ref.label}: ${ref.processName ?? "process"}(${parts.join(", ")})`;
}

function isWithin(root: string, target: string, allowEqual: boolean): boolean {
  const rel = path.relative(root, target);
  if (rel === "") {
    return allowEqual;
  }
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function realpathOrSelf(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
  }
}

/**
 * Resolve `savePath` and make sure it lands inside one of `allowedRoots`,
 * following symlinks on the nearest existing ancestor so a link inside the
 * working directory cannot redirect the write elsewhere. Creates missing
 * parent directories only after the check passes. Returns the absolute path.
 */
export async function resolveSafeSavePath(
  savePath: string,
  allowedRoots: string[]
): Promise<string> {
  const trimmed = savePath.trim();
  if (!trimmed) {
    throw new Error("save_path refused: path is empty.");
  }
  const resolved = path.resolve(trimmed);
  const lexicalRoots = allowedRoots.map((r) => path.resolve(r));
  const realRoots = await Promise.all(lexicalRoots.map(realpathOrSelf));
  const roots = Array.from(new Set([...lexicalRoots, ...realRoots]));
  const rootList = Array.from(new Set(lexicalRoots)).join(", ");

  if (!roots.some((root) => isWithin(root, resolved, false))) {
    throw new Error(
      `save_path refused: ${resolved} is outside the allowed directories (${rootList}).`
    );
  }

  // Find the nearest existing ancestor and check where it really points.
  let ancestor = path.dirname(resolved);
  for (;;) {
    try {
      await lstat(ancestor);
      break;
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
  }
  const realAncestor = await realpathOrSelf(ancestor);
  if (!realRoots.some((root) => isWithin(root, realAncestor, true))) {
    throw new Error(
      `save_path refused: ${resolved} resolves through a symlink outside the allowed directories (${rootList}).`
    );
  }

  try {
    const stat = await lstat(resolved);
    if (stat.isSymbolicLink()) {
      throw new Error(`save_path refused: ${resolved} is a symbolic link.`);
    }
    if (stat.isDirectory()) {
      throw new Error(`save_path refused: ${resolved} is a directory.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("save_path refused")) {
      throw err;
    }
    // ENOENT: file does not exist yet, which is fine.
  }

  await mkdir(path.dirname(resolved), { recursive: true });
  return resolved;
}

function computeReductionPct(beforeUs: number, afterUs: number): number | null {
  if (!Number.isFinite(beforeUs) || !Number.isFinite(afterUs) || beforeUs <= 0) {
    return null;
  }
  const pct = ((beforeUs - afterUs) / beforeUs) * 100;
  return Math.round(pct * 10) / 10;
}

function isApsSafetyProtected(state: EnrichedTelemetry): boolean {
  const { aps } = state.snapshot;
  if (!state.snapshot.host.aps_enabled || aps.length === 0) {
    return !state.anomalies.some((a) => a.kind === "APS_SATURATION");
  }
  const safetyProcess = state.snapshot.processes.find(
    (p) => p.role === "safety" || /brake/i.test(p.name)
  );
  const safetyPartitions = aps.filter(
    (p) =>
      (safetyProcess?.aps_partition_id !== undefined &&
        p.id === safetyProcess.aps_partition_id) ||
      /safety|brake/i.test(p.name)
  );
  const checked = safetyPartitions.length > 0 ? safetyPartitions : aps;
  return checked.every((p) => p.bankruptcies === 0 && p.usage_pct <= p.budget_pct);
}

function evaluateRecovery(
  state: EnrichedTelemetry,
  latencyThresholdUs: number
): {
  faultCleared: boolean;
  anomaliesCleared: boolean;
  deadlocksCleared: boolean;
  brakeLatencyRecovered: boolean;
} {
  const rig = state.snapshot.rig_metrics;
  return {
    faultCleared: rig.active_fault === "none",
    anomaliesCleared: state.anomalies.length === 0,
    deadlocksCleared: state.graph.deadlocks.length === 0,
    brakeLatencyRecovered:
      rig.brake_last_latency_us <= latencyThresholdUs &&
      rig.brake_p99_us <= HARD_BRAKE_DEADLINE_US
  };
}

function formatBlockedTarget(blocked: {
  kind: string;
  pid?: number;
  tid?: number;
  chid?: number;
  coid?: number;
  scoid?: number;
  sync_id?: string;
}): string {
  const parts: string[] = [];
  if (blocked.pid !== undefined) parts.push(`pid=${blocked.pid}`);
  if (blocked.tid !== undefined) parts.push(`tid=${blocked.tid}`);
  if (blocked.chid !== undefined) parts.push(`chid=${blocked.chid}`);
  if (blocked.coid !== undefined) parts.push(`coid=${blocked.coid}`);
  if (blocked.scoid !== undefined) parts.push(`scoid=${blocked.scoid}`);
  if (blocked.sync_id !== undefined) parts.push(`sync=${blocked.sync_id}`);
  return parts.join(",");
}

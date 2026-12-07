import { z } from "zod";

export const ThreadStateSchema = z.enum([
  "DEAD", "RUNNING", "READY", "STOPPED",
  "SEND", "RECEIVE", "REPLY",
  "STACK", "WAITTHREAD", "WAITPAGE",
  "SIGSUSPEND", "SIGWAITINFO", "NANOSLEEP",
  "MUTEX", "CONDVAR", "JOIN", "INTR", "SEM",
  "WAITCTX", "NET_SEND", "NET_REPLY", "UNKNOWN"
]);
export type ThreadState = z.infer<typeof ThreadStateSchema>;

export const FaultScenarioSchema = z.enum([
  "none",
  "stall_reply",
  "ipc_deadlock",
  "prio_inversion",
  "cpu_hog"
]);
export type FaultScenario = z.infer<typeof FaultScenarioSchema>;

export const BlockedTargetSchema = z.object({
  kind: z.enum(["none", "connect", "channel", "sync", "join"]),
  pid: z.number().int().nonnegative().optional(),
  tid: z.number().int().nonnegative().optional(),
  chid: z.number().int().nonnegative().optional(),
  coid: z.number().int().optional(),
  scoid: z.number().int().optional(),
  sync_id: z.string().optional()
});
export type BlockedTarget = z.infer<typeof BlockedTargetSchema>;

export const ThreadInfoSchema = z.object({
  tid: z.number().int().positive(),
  name: z.string().optional(),
  state: ThreadStateSchema,
  policy: z.enum(["FIFO", "RR", "OTHER", "SPORADIC", "UNKNOWN"]).default("UNKNOWN"),
  priority: z.number().int().min(0).max(255),
  real_priority: z.number().int().min(0).max(255),
  last_cpu: z.number().int().nonnegative(),
  sutime_ns: z.number().nonnegative(),
  blocked: BlockedTargetSchema
});
export type ThreadInfo = z.infer<typeof ThreadInfoSchema>;

export const ChannelInfoSchema = z.object({
  chid: z.number().int().nonnegative(),
  flags: z.number().int(),
  send_queue: z.number().int().nonnegative().optional(),
  receive_queue: z.number().int().nonnegative().optional(),
  reply_queue: z.number().int().nonnegative().optional()
});
export type ChannelInfo = z.infer<typeof ChannelInfoSchema>;

export const ProcessRoleSchema = z.enum([
  "kernel", "safety", "resmgr", "compute", "noncritical", "system"
]);
export type ProcessRole = z.infer<typeof ProcessRoleSchema>;

export const ProcessInfoSchema = z.object({
  pid: z.number().int().positive(),
  ppid: z.number().int().nonnegative(),
  uid: z.number().int().nonnegative().optional(),
  name: z.string(),
  role: ProcessRoleSchema.default("system"),
  resmgr_path: z.string().optional(),
  aps_partition_id: z.number().int().nonnegative().optional(),
  channels: z.array(ChannelInfoSchema),
  threads: z.array(ThreadInfoSchema)
});
export type ProcessInfo = z.infer<typeof ProcessInfoSchema>;

export const ApsPartitionSchema = z.object({
  id: z.number().int().nonnegative(),
  name: z.string(),
  parent_id: z.number().int().optional(),
  budget_pct: z.number().min(0).max(100),
  usage_pct: z.number().min(0).max(100),
  critical_budget_ns: z.number().nonnegative().optional(),
  critical_used_ns: z.number().nonnegative(),
  bankruptcies: z.number().int().nonnegative()
});
export type ApsPartition = z.infer<typeof ApsPartitionSchema>;

export const RigMetricsSchema = z.object({
  active_fault: FaultScenarioSchema,
  brake_loop_hz: z.number().nonnegative(),
  brake_last_latency_us: z.number().nonnegative(),
  brake_p50_us: z.number().nonnegative().optional(),
  brake_p99_us: z.number().nonnegative(),
  deadline_misses: z.number().int().nonnegative(),
  lidar_frames_total: z.number().int().nonnegative().optional(),
  resmgr_device: z.string().optional()
});
export type RigMetrics = z.infer<typeof RigMetricsSchema>;

export const HostInfoSchema = z.object({
  arch: z.string(),
  qnx_ver: z.string(),
  kernel: z.string().default("procnto-smp-instr"),
  cpus: z.number().int().positive(),
  aps_enabled: z.boolean(),
  procfs_scope: z.enum(["full", "self_only"]),
  source_mode: z.enum(["live_qnx", "replay", "mock"]),
  resmgr_path: z.string().optional()
});
export type HostInfo = z.infer<typeof HostInfoSchema>;

export const SnapshotMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal("snapshot"),
  seq: z.number().int().nonnegative(),
  ts_ns: z.number().nonnegative(),
  host: HostInfoSchema,
  processes: z.array(ProcessInfoSchema),
  aps: z.array(ApsPartitionSchema),
  rig_metrics: RigMetricsSchema
});
export type SnapshotMessage = z.infer<typeof SnapshotMessageSchema>;

export const TraceSummaryMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal("trace_summary"),
  id: z.string(),
  ts_ns: z.number().nonnegative(),
  duration_ms: z.number().int().positive(),
  total_events: z.number().int().nonnegative(),
  context_switches: z.number().int().nonnegative(),
  ipc_calls: z.object({
    msg_sendv: z.number().int().nonnegative(),
    msg_receivev: z.number().int().nonnegative(),
    msg_replyv: z.number().int().nonnegative(),
    pulses: z.number().int().nonnegative()
  }),
  ipc_latency_us: z.object({
    p50: z.number().nonnegative(),
    p95: z.number().nonnegative(),
    p99: z.number().nonnegative(),
    max: z.number().nonnegative()
  }),
  top_talkers: z.array(
    z.object({
      from: z.string(),
      to: z.string(),
      count: z.number().int().nonnegative(),
      avg_us: z.number().nonnegative()
    })
  ).default([])
});
export type TraceSummaryMessage = z.infer<typeof TraceSummaryMessageSchema>;

export const CommandAckMessageSchema = z.object({
  v: z.literal(1),
  type: z.literal("ack"),
  id: z.string(),
  ok: z.boolean(),
  message: z.string().optional()
});
export type CommandAckMessage = z.infer<typeof CommandAckMessageSchema>;

export const HostCommandSchema = z.object({
  v: z.literal(1),
  cmd: z.enum(["inject_fault", "clear_fault", "capture_trace", "set_interval", "ping"]),
  id: z.string(),
  scenario: FaultScenarioSchema.optional(),
  duration_ms: z.number().int().min(100).max(5000).optional(),
  interval_ms: z.number().int().min(100).max(2000).optional(),
  params: z.record(z.unknown()).optional()
});
export type HostCommand = z.infer<typeof HostCommandSchema>;

/* ---------- Host-side Enriched Analysis Types ---------- */

export interface IpcNode {
  pid: number;
  name: string;
  role: ProcessRole;
  resmgrPath?: string;
  threadCount: number;
  maxEffectivePrio: number;
  maxBasePrio: number;
  piActive: boolean;
  inDeadlock: boolean;
  cpuPct: number;
  apsPartitionId?: number;
}

export interface IpcEdge {
  id: string;
  fromPid: number;
  fromTid: number;
  fromName: string;
  toPid: number;
  toName: string;
  state: "SEND" | "REPLY";
  chid: number;
  coid?: number;
  clientPrio: number;
  serverEffectivePrio: number;
  serverBasePrio: number;
  priorityInherited: boolean;
  inDeadlock: boolean;
}

export interface PriorityInheritanceEvent {
  pid: number;
  tid: number;
  processName: string;
  basePrio: number;
  effectivePrio: number;
  boostDelta: number;
  causedByPid?: number;
  causedByName?: string;
}

export interface DeadlockCycle {
  pids: number[];
  names: string[];
  edges: Array<{ from: string; to: string; state: "SEND" | "REPLY"; chid: number }>;
}

export type AnomalyKind =
  | "IPC_DEADLOCK"
  | "PRIORITY_INVERSION"
  | "RESMGR_STALL"
  | "APS_SATURATION"
  | "DEADLINE_MISS";

export interface AnomalyItem {
  id: string;
  kind: AnomalyKind;
  severity: "critical" | "warning" | "info";
  title: string;
  summary: string;
  involvedPids: number[];
  involvedNames: string[];
  evidence: Record<string, unknown>;
}

export interface JitterPoint {
  seq: number;
  tsMs: number;
  lastUs: number;
  p99Us: number;
  fault: FaultScenario;
}

/* ---------- Stage 4B: Actionable Fix Copilot Types ---------- */

export interface EvidenceRef {
  label: string;
  pid: number;
  tid?: number;
  chid?: number;
  coid?: number;
  processName?: string;
  state?: string;
}

export interface FixPatch {
  id: string;
  title: string;
  /** Repo-relative path of the file the diff applies to, e.g. target/demo_rig/lidar_resmgr.c */
  file: string;
  language: "c";
  /** One-sentence reason this change removes the detected failure mode. */
  rationale: string;
  /** QNX APIs the patch introduces or relies on, e.g. ["TimerTimeout", "MsgSendPulse"]. */
  qnxApis: string[];
  /** Standard unified diff (--- a/... +++ b/... @@ hunks) that `git apply --check` accepts against the repo. */
  unifiedDiff: string;
}

export interface IncidentReport {
  generatedAt: string;
  title: string;
  severity: "healthy" | "warning" | "critical";
  /** Suggested download name, e.g. qnxlens-incident-ipc_deadlock-2026-12-07T18-40-00Z.md */
  filename: string;
  /** GitHub-flavored Markdown ready to paste into an Issue / Jira / PR review. */
  markdown: string;
}

export interface DiagnosisResult {
  generatedAt: string;
  engine: "deterministic" | "hybrid_llm";
  severity: "healthy" | "warning" | "critical";
  headline: string;
  rootCause: string;
  qnxMechanism: string;
  evidenceChain: string[];
  recommendedFixC: string;
  verificationSteps: string[];
  /** Stage 4B: structured PID/TID/Channel evidence for clickable chips. */
  evidenceRefs?: EvidenceRef[];
  /** Stage 4B: applyable unified-diff patches against the real repo sources. */
  fixPatches?: FixPatch[];
}

export interface EnrichedTelemetry {
  snapshot: SnapshotMessage;
  connection: {
    mode: "live" | "mock" | "replay";
    connected: boolean;
    targetAddr: string;
    recording: boolean;
    recordedFrames: number;
    replayFile?: string;
  };
  graph: {
    nodes: IpcNode[];
    edges: IpcEdge[];
    deadlocks: DeadlockCycle[];
  };
  piEvents: PriorityInheritanceEvent[];
  anomalies: AnomalyItem[];
  jitterHistory: JitterPoint[];
  latestTrace: TraceSummaryMessage | null;
}

/* ---------- Stage 4A: General-Purpose Workbench Types ---------- */

export interface HistoryFrameSummary {
  index: number;
  seq: number;
  ts_ns: number;
  fault: FaultScenario;
  brakeLastUs: number;
  brakeP99Us: number;
  deadlockCount: number;
  anomalyCount: number;
  piCount: number;
}

export interface PlaybackState {
  mode: "live" | "mock" | "replay";
  paused: boolean;
  cursor: number;
  totalFrames: number;
  replayFile?: string;
}

export interface TargetProbeResult {
  ok: boolean;
  reachable: boolean;
  host: string;
  port: number;
  rttMs?: number;
  protocolVerified: boolean;
  hostInfo?: HostInfo;
  processCount?: number;
  error?: string;
}

export interface ProcessConnectionItem {
  direction: "outbound" | "inbound";
  tid: number;
  peerPid: number;
  peerName: string;
  chid: number;
  coid?: number;
  scoid?: number;
  state: "SEND" | "REPLY";
}

export interface ProcessSummaryItem {
  pid: number;
  ppid: number;
  uid?: number;
  name: string;
  role: ProcessRole;
  resmgrPath?: string;
  threadCount: number;
  channelCount: number;
  maxEffectivePrio: number;
  maxBasePrio: number;
  piActive: boolean;
  inDeadlock: boolean;
  cpuPct: number;
  apsPartitionId?: number;
}

export interface ProcessDetailResponse {
  process: ProcessInfo;
  node: IpcNode | null;
  parent: { pid: number; name: string } | null;
  children: Array<{ pid: number; name: string; role: ProcessRole }>;
  inboundEdges: IpcEdge[];
  outboundEdges: IpcEdge[];
  activeConnections: ProcessConnectionItem[];
  piEvents: PriorityInheritanceEvent[];
  anomalies: AnomalyItem[];
  traceTalkers: Array<{ from: string; to: string; count: number; avg_us: number }>;
}

export interface PerfettoTraceEvent {
  name: string;
  cat?: string;
  ph: "M" | "X" | "i" | "C" | "s" | "f";
  ts?: number;
  dur?: number;
  pid: number;
  tid?: number;
  id?: string | number;
  s?: "g" | "p" | "t";
  bp?: "e";
  args?: Record<string, unknown>;
}

export interface PerfettoTraceDocument {
  traceEvents: PerfettoTraceEvent[];
  displayTimeUnit: "ms" | "ns";
  otherData: {
    generator: string;
    version: string;
    arch?: string;
    qnx_ver?: string;
    kernel?: string;
    source_mode?: string;
    frameCount: number;
    traceBurstCount: number;
    generatedAt: string;
  };
}

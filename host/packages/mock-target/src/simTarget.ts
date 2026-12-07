import { EventEmitter } from "node:events";
import net from "node:net";
import {
  ApsPartition,
  CommandAckMessage,
  FaultScenario,
  HostCommand,
  HostCommandSchema,
  ProcessInfo,
  RigMetrics,
  SnapshotMessage,
  TraceSummaryMessage
} from "@qnx-lens/shared";

export interface MockTargetOptions {
  intervalMs?: number;
  sourceMode?: "mock" | "replay" | "live_qnx";
  seed?: number;
  initialFault?: FaultScenario;
  stallDelayMs?: number;
}

export interface TcpMockServerHandle {
  server: net.Server;
  target: QnxMockTarget;
  port: number;
  host: string;
  close: () => Promise<void>;
}

/** Deterministic PRNG (Mulberry32) for repeatable realistic jitter. */
function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class QnxMockTarget extends EventEmitter {
  private intervalMs: number;
  private sourceMode: "mock" | "replay" | "live_qnx";
  private timer: NodeJS.Timeout | null = null;
  private rng: () => number;

  private seq = 0;
  private fault: FaultScenario = "none";
  private stallDelayMs = 120;
  private faultTicks = 0;

  private deadlineMisses = 0;
  private lidarFramesTotal = 1200;
  private apsBankruptcies = 0;
  private baseTsNs: number;

  // Cumulative per-(pid:tid) CPU execution time in nanoseconds
  private sutimeMap = new Map<string, number>();

  private lastSnapshot: SnapshotMessage | null = null;

  constructor(options: MockTargetOptions = {}) {
    super();
    this.intervalMs = options.intervalMs ?? 250;
    this.sourceMode = options.sourceMode ?? "mock";
    this.rng = createRng(options.seed ?? 0x514e5838); // "QNX8"
    this.fault = options.initialFault ?? "none";
    this.stallDelayMs = options.stallDelayMs ?? 120;
    this.baseTsNs = Date.now() * 1_000_000;
  }

  public start(): void {
    if (this.timer) return;
    // Emit an initial snapshot immediately so subscribers are populated right away
    this.tick();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public getFault(): FaultScenario {
    return this.fault;
  }

  public getIntervalMs(): number {
    return this.intervalMs;
  }

  public getSnapshot(): SnapshotMessage {
    if (!this.lastSnapshot) {
      return this.generateSnapshot();
    }
    return this.lastSnapshot;
  }

  public setFault(scenario: FaultScenario, delayMs?: number): void {
    this.fault = scenario;
    if (typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs > 0) {
      this.stallDelayMs = Math.min(5000, Math.max(10, Math.round(delayMs)));
    }
    this.faultTicks = 0;
    if (scenario === "none") {
      // Reset stall delay back to realistic default when clearing
      this.stallDelayMs = 120;
    }
    // Produce a fresh snapshot right away so callers see the transition immediately
    this.tick();
  }

  public handleCommand(rawCmd: HostCommand | Record<string, unknown>): CommandAckMessage {
    const parsed = HostCommandSchema.safeParse(rawCmd);
    if (!parsed.success) {
      const id = typeof (rawCmd as { id?: unknown })?.id === "string" ? (rawCmd as { id: string }).id : "invalid";
      return {
        v: 1,
        type: "ack",
        id,
        ok: false,
        message: `invalid_command: ${parsed.error.issues[0]?.message ?? "schema error"}`
      };
    }

    const cmd = parsed.data;
    switch (cmd.cmd) {
      case "inject_fault": {
        const scenario: FaultScenario = cmd.scenario ?? "stall_reply";
        const paramDelay =
          typeof cmd.params?.delay_ms === "number"
            ? cmd.params.delay_ms
            : typeof cmd.params?.delayMs === "number"
              ? cmd.params.delayMs
              : typeof (rawCmd as { delay_ms?: unknown }).delay_ms === "number"
                ? (rawCmd as { delay_ms: number }).delay_ms
                : undefined;
        this.setFault(scenario, paramDelay);
        return {
          v: 1,
          type: "ack",
          id: cmd.id,
          ok: true,
          message: `fault_injected:${scenario}`
        };
      }

      case "clear_fault": {
        this.setFault("none");
        return {
          v: 1,
          type: "ack",
          id: cmd.id,
          ok: true,
          message: "fault_cleared"
        };
      }

      case "set_interval": {
        if (cmd.interval_ms !== undefined && cmd.interval_ms >= 100 && cmd.interval_ms <= 2000) {
          this.intervalMs = cmd.interval_ms;
          if (this.timer) {
            clearInterval(this.timer);
            this.timer = setInterval(() => this.tick(), this.intervalMs);
          }
          return {
            v: 1,
            type: "ack",
            id: cmd.id,
            ok: true,
            message: `interval_set:${this.intervalMs}`
          };
        }
        return {
          v: 1,
          type: "ack",
          id: cmd.id,
          ok: false,
          message: "interval_out_of_range"
        };
      }

      case "capture_trace": {
        const durationMs = cmd.duration_ms ?? 1000;
        const trace = this.generateTraceSummary(cmd.id, durationMs);
        this.emit("trace", trace);
        return {
          v: 1,
          type: "ack",
          id: cmd.id,
          ok: true,
          message: "trace_captured"
        };
      }

      case "ping": {
        return {
          v: 1,
          type: "ack",
          id: cmd.id,
          ok: true,
          message: "pong"
        };
      }
    }
  }

  public generateTraceSummary(id: string, durationMs = 1000): TraceSummaryMessage {
    const scale = durationMs / 1000;
    const nowNs = this.nextTsNs();
    const jitter = () => 0.92 + this.rng() * 0.16;

    switch (this.fault) {
      case "ipc_deadlock":
        return {
          v: 1,
          type: "trace_summary",
          id,
          ts_ns: nowNs,
          duration_ms: durationMs,
          total_events: Math.round(9200 * scale * jitter()),
          context_switches: Math.round(1150 * scale * jitter()),
          ipc_calls: {
            msg_sendv: Math.round(140 * scale),
            msg_receivev: Math.round(95 * scale),
            msg_replyv: Math.round(88 * scale),
            pulses: Math.round(320 * scale)
          },
          ipc_latency_us: {
            p50: 420.5,
            p95: 485000.0,
            p99: 980000.0,
            max: 1000000.0
          },
          top_talkers: [
            { from: "brake_ctrl", to: "lidar_resmgr", count: 1, avg_us: 995000.0 },
            { from: "lidar_resmgr", to: "planner_node", count: 1, avg_us: 998000.0 },
            { from: "planner_node", to: "lidar_resmgr", count: 1, avg_us: 998000.0 },
            { from: "qnx-lens-agent", to: "procnto-smp-instr", count: Math.round(84 * scale), avg_us: 34.2 }
          ]
        };

      case "stall_reply": {
        const stallUs = this.stallDelayMs * 1000;
        return {
          v: 1,
          type: "trace_summary",
          id,
          ts_ns: nowNs,
          duration_ms: durationMs,
          total_events: Math.round(16400 * scale * jitter()),
          context_switches: Math.round(2840 * scale * jitter()),
          ipc_calls: {
            msg_sendv: Math.round(520 * scale),
            msg_receivev: Math.round(518 * scale),
            msg_replyv: Math.round(510 * scale),
            pulses: Math.round(410 * scale)
          },
          ipc_latency_us: {
            p50: Math.round(stallUs * 0.96),
            p95: Math.round(stallUs * 1.04),
            p99: Math.round(stallUs * 1.12),
            max: Math.round(stallUs * 1.18)
          },
          top_talkers: [
            { from: "brake_ctrl", to: "lidar_resmgr", count: Math.max(1, Math.round((durationMs / Math.max(20, this.stallDelayMs)))), avg_us: stallUs },
            { from: "planner_node", to: "lidar_resmgr", count: Math.max(1, Math.round((durationMs / Math.max(20, this.stallDelayMs)))), avg_us: stallUs * 1.45 },
            { from: "qnx-lens-agent", to: "procnto-smp-instr", count: Math.round(96 * scale), avg_us: 29.8 }
          ]
        };
      }

      case "prio_inversion":
        return {
          v: 1,
          type: "trace_summary",
          id,
          ts_ns: nowNs,
          duration_ms: durationMs,
          total_events: Math.round(31800 * scale * jitter()),
          context_switches: Math.round(6420 * scale * jitter()),
          ipc_calls: {
            msg_sendv: Math.round(980 * scale),
            msg_receivev: Math.round(978 * scale),
            msg_replyv: Math.round(970 * scale),
            pulses: Math.round(510 * scale)
          },
          ipc_latency_us: {
            p50: 38400.0,
            p95: 72600.0,
            p99: 84200.0,
            max: 96500.0
          },
          top_talkers: [
            { from: "brake_ctrl", to: "lidar_resmgr", count: Math.round(16 * scale), avg_us: 61800.0 },
            { from: "planner_node", to: "lidar_resmgr", count: Math.round(14 * scale), avg_us: 64100.0 },
            { from: "qnx-lens-agent", to: "procnto-smp-instr", count: Math.round(92 * scale), avg_us: 36.4 }
          ]
        };

      case "cpu_hog":
        return {
          v: 1,
          type: "trace_summary",
          id,
          ts_ns: nowNs,
          duration_ms: durationMs,
          total_events: Math.round(48200 * scale * jitter()),
          context_switches: Math.round(11250 * scale * jitter()),
          ipc_calls: {
            msg_sendv: Math.round(2480 * scale),
            msg_receivev: Math.round(2480 * scale),
            msg_replyv: Math.round(2478 * scale),
            pulses: Math.round(690 * scale)
          },
          ipc_latency_us: {
            p50: 192.4,
            p95: 328.0,
            p99: 412.6,
            max: 534.0
          },
          top_talkers: [
            { from: "brake_ctrl", to: "lidar_resmgr", count: Math.round(50 * scale), avg_us: 215.3 },
            { from: "planner_node", to: "lidar_resmgr", count: Math.round(25 * scale), avg_us: 288.7 },
            { from: "qnx-lens-agent", to: "procnto-smp-instr", count: Math.round(110 * scale), avg_us: 31.1 }
          ]
        };

      case "none":
      default:
        return {
          v: 1,
          type: "trace_summary",
          id,
          ts_ns: nowNs,
          duration_ms: durationMs,
          total_events: Math.round(24600 * scale * jitter()),
          context_switches: Math.round(4180 * scale * jitter()),
          ipc_calls: {
            msg_sendv: Math.round(2540 * scale),
            msg_receivev: Math.round(2540 * scale),
            msg_replyv: Math.round(2540 * scale),
            pulses: Math.round(640 * scale)
          },
          ipc_latency_us: {
            p50: 148.2,
            p95: 236.5,
            p99: 284.0,
            max: 362.0
          },
          top_talkers: [
            { from: "brake_ctrl", to: "lidar_resmgr", count: Math.round(50 * scale), avg_us: 164.8 },
            { from: "planner_node", to: "lidar_resmgr", count: Math.round(25 * scale), avg_us: 210.4 },
            { from: "qnx-lens-agent", to: "procnto-smp-instr", count: Math.round(105 * scale), avg_us: 26.5 }
          ]
        };
    }
  }

  public tick(): SnapshotMessage {
    const snap = this.generateSnapshot();
    this.lastSnapshot = snap;
    this.emit("snapshot", snap);
    return snap;
  }

  private nextTsNs(): number {
    return this.baseTsNs + this.seq * this.intervalMs * 1_000_000;
  }

  private bumpSutime(key: string, deltaNs: number): number {
    const prev = this.sutimeMap.get(key) ?? Math.round(25_000_000 + this.rng() * 50_000_000);
    const next = prev + Math.max(0, Math.round(deltaNs));
    this.sutimeMap.set(key, next);
    return next;
  }

  public generateSnapshot(): SnapshotMessage {
    this.seq += 1;
    if (this.fault !== "none") {
      this.faultTicks += 1;
    }

    const tsNs = this.nextTsNs();
    const dtNs = this.intervalMs * 1_000_000;
    const cpus = 4;
    const rand = () => this.rng();

    // Base CPU fractions (out of total 4-CPU capacity, scaled to dtNs * cpus)
    const totalCapNs = dtNs * cpus;

    // Build processes, APS partitions, and rig metrics based on active fault
    let processes: ProcessInfo[];
    let aps: ApsPartition[];
    let rigMetrics: RigMetrics;

    const procnto: ProcessInfo = {
      pid: 1,
      ppid: 0,
      uid: 0,
      name: "procnto-smp-instr",
      role: "kernel",
      aps_partition_id: 0,
      channels: [{ chid: 1, flags: 0, send_queue: 0, receive_queue: 2, reply_queue: 0 }],
      threads: [
        {
          tid: 1,
          name: "proc_worker_0",
          state: "RECEIVE",
          policy: "FIFO",
          priority: 63,
          real_priority: 63,
          last_cpu: 0,
          sutime_ns: this.bumpSutime("1:1", totalCapNs * (0.012 + rand() * 0.004)),
          blocked: { kind: "channel", chid: 1 }
        },
        {
          tid: 2,
          name: "proc_worker_1",
          state: "RECEIVE",
          policy: "FIFO",
          priority: 63,
          real_priority: 63,
          last_cpu: 1,
          sutime_ns: this.bumpSutime("1:2", totalCapNs * (0.008 + rand() * 0.003)),
          blocked: { kind: "channel", chid: 1 }
        }
      ]
    };

    const agent: ProcessInfo = {
      pid: 102,
      ppid: 1,
      uid: 0,
      name: "qnx-lens-agent",
      role: "system",
      resmgr_path: "/dev/qnxlens",
      aps_partition_id: 0,
      channels: [{ chid: 1, flags: 0x100, send_queue: 0, receive_queue: 1, reply_queue: 0 }],
      threads: [
        {
          tid: 1,
          name: "resmgr_dispatch",
          state: "RECEIVE",
          policy: "RR",
          priority: 14,
          real_priority: 14,
          last_cpu: 0,
          sutime_ns: this.bumpSutime("102:1", totalCapNs * (0.005 + rand() * 0.002)),
          blocked: { kind: "channel", chid: 1 }
        },
        {
          tid: 2,
          name: "tcp_stream",
          state: "RUNNING",
          policy: "RR",
          priority: 12,
          real_priority: 12,
          last_cpu: 1,
          sutime_ns: this.bumpSutime("102:2", totalCapNs * (0.011 + rand() * 0.004)),
          blocked: { kind: "none" }
        }
      ]
    };

    if (this.fault === "ipc_deadlock") {
      this.deadlineMisses += Math.max(1, Math.round(this.intervalMs / 20));
      const stuckUs = Math.min(2_500_000, 180_000 + this.faultTicks * this.intervalMs * 1000);

      const lidar: ProcessInfo = {
        pid: 201,
        ppid: 1,
        uid: 0,
        name: "lidar_resmgr",
        role: "resmgr",
        resmgr_path: "/dev/lidar",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 1, receive_queue: 0, reply_queue: 1 }],
        threads: [
          {
            tid: 1,
            name: "resmgr_worker",
            state: "REPLY",
            policy: "RR",
            priority: 50,
            real_priority: 15,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("201:1", 0),
            blocked: { kind: "connect", pid: 203, chid: 1, coid: 5, scoid: 1073741827 }
          },
          {
            tid: 2,
            name: "bg_calibration",
            state: "NANOSLEEP",
            policy: "RR",
            priority: 10,
            real_priority: 10,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("201:2", totalCapNs * 0.001),
            blocked: { kind: "none" }
          }
        ]
      };

      const brake: ProcessInfo = {
        pid: 202,
        ppid: 1,
        uid: 0,
        name: "brake_ctrl",
        role: "safety",
        aps_partition_id: 1,
        channels: [{ chid: 1, flags: 0x100, send_queue: 0, receive_queue: 0, reply_queue: 0 }],
        threads: [
          {
            tid: 1,
            name: "brake_loop_50hz",
            state: "REPLY",
            policy: "FIFO",
            priority: 50,
            real_priority: 50,
            last_cpu: 0,
            sutime_ns: this.bumpSutime("202:1", 0),
            blocked: { kind: "connect", pid: 201, chid: 1, coid: 3, scoid: 1073741825 }
          }
        ]
      };

      const planner: ProcessInfo = {
        pid: 203,
        ppid: 1,
        uid: 0,
        name: "planner_node",
        role: "compute",
        resmgr_path: "/dev/planner",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 0, receive_queue: 0, reply_queue: 1 }],
        threads: [
          {
            tid: 1,
            name: "planner_main",
            state: "NANOSLEEP",
            policy: "RR",
            priority: 30,
            real_priority: 30,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("203:1", totalCapNs * 0.002),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "planner_resmgr",
            state: "SEND",
            policy: "RR",
            priority: 50,
            real_priority: 28,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("203:2", 0),
            blocked: { kind: "connect", pid: 201, chid: 1, coid: 4, scoid: 1073741826 }
          }
        ]
      };

      const info: ProcessInfo = {
        pid: 204,
        ppid: 1,
        uid: 1000,
        name: "infotainment_hog",
        role: "noncritical",
        aps_partition_id: 3,
        channels: [],
        threads: [
          {
            tid: 1,
            name: "media_ui_loop",
            state: "RUNNING",
            policy: "RR",
            priority: 12,
            real_priority: 12,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("204:1", totalCapNs * (0.04 + rand() * 0.015)),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "shader_worker",
            state: "NANOSLEEP",
            policy: "RR",
            priority: 12,
            real_priority: 12,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("204:2", totalCapNs * 0.012),
            blocked: { kind: "none" }
          }
        ]
      };

      processes = [procnto, agent, lidar, brake, planner, info];
      aps = [
        { id: 0, name: "System", budget_pct: 20, usage_pct: round1(3.8 + rand() * 1.1), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: 0 },
        { id: 1, name: "SafetyBrake", budget_pct: 40, usage_pct: 0.1, critical_budget_ns: 5_000_000, critical_used_ns: 0, bankruptcies: 0 },
        { id: 2, name: "SensorPipeline", budget_pct: 25, usage_pct: 0.4, critical_budget_ns: 2_000_000, critical_used_ns: 0, bankruptcies: 0 },
        { id: 3, name: "Infotainment", budget_pct: 15, usage_pct: round1(5.4 + rand() * 1.6), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: this.apsBankruptcies }
      ];
      rigMetrics = {
        active_fault: "ipc_deadlock",
        brake_loop_hz: 0.0,
        brake_last_latency_us: Math.round(stuckUs),
        brake_p50_us: Math.round(stuckUs * 0.72),
        brake_p99_us: Math.round(stuckUs),
        deadline_misses: this.deadlineMisses,
        lidar_frames_total: this.lidarFramesTotal,
        resmgr_device: "/dev/lidar"
      };
    } else if (this.fault === "stall_reply") {
      this.deadlineMisses += Math.max(1, Math.round(this.intervalMs / 40));
      this.lidarFramesTotal += 2;
      const stallUs = this.stallDelayMs * 1000;
      const lastUs = Math.round(stallUs * (0.95 + rand() * 0.12));

      const lidar: ProcessInfo = {
        pid: 201,
        ppid: 1,
        uid: 0,
        name: "lidar_resmgr",
        role: "resmgr",
        resmgr_path: "/dev/lidar",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 1, receive_queue: 0, reply_queue: 1 }],
        threads: [
          {
            tid: 1,
            name: "resmgr_worker",
            state: "NANOSLEEP",
            policy: "RR",
            priority: 50,
            real_priority: 15,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("201:1", totalCapNs * 0.006),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "bg_calibration",
            state: "NANOSLEEP",
            policy: "RR",
            priority: 10,
            real_priority: 10,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("201:2", totalCapNs * 0.002),
            blocked: { kind: "none" }
          }
        ]
      };

      const brake: ProcessInfo = {
        pid: 202,
        ppid: 1,
        uid: 0,
        name: "brake_ctrl",
        role: "safety",
        aps_partition_id: 1,
        channels: [{ chid: 1, flags: 0x100, send_queue: 0, receive_queue: 0, reply_queue: 0 }],
        threads: [
          {
            tid: 1,
            name: "brake_loop_50hz",
            state: "REPLY",
            policy: "FIFO",
            priority: 50,
            real_priority: 50,
            last_cpu: 0,
            sutime_ns: this.bumpSutime("202:1", totalCapNs * 0.008),
            blocked: { kind: "connect", pid: 201, chid: 1, coid: 3, scoid: 1073741825 }
          }
        ]
      };

      const planner: ProcessInfo = {
        pid: 203,
        ppid: 1,
        uid: 0,
        name: "planner_node",
        role: "compute",
        resmgr_path: "/dev/planner",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 0, receive_queue: 1, reply_queue: 0 }],
        threads: [
          {
            tid: 1,
            name: "planner_main",
            state: "SEND",
            policy: "RR",
            priority: 30,
            real_priority: 30,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("203:1", totalCapNs * 0.005),
            blocked: { kind: "connect", pid: 201, chid: 1, coid: 4, scoid: 1073741826 }
          },
          {
            tid: 2,
            name: "planner_resmgr",
            state: "RECEIVE",
            policy: "RR",
            priority: 28,
            real_priority: 28,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("203:2", totalCapNs * 0.002),
            blocked: { kind: "channel", chid: 1 }
          }
        ]
      };

      const info: ProcessInfo = {
        pid: 204,
        ppid: 1,
        uid: 1000,
        name: "infotainment_hog",
        role: "noncritical",
        aps_partition_id: 3,
        channels: [],
        threads: [
          {
            tid: 1,
            name: "media_ui_loop",
            state: "RUNNING",
            policy: "RR",
            priority: 12,
            real_priority: 12,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("204:1", totalCapNs * (0.045 + rand() * 0.015)),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "shader_worker",
            state: "NANOSLEEP",
            policy: "RR",
            priority: 12,
            real_priority: 12,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("204:2", totalCapNs * 0.014),
            blocked: { kind: "none" }
          }
        ]
      };

      processes = [procnto, agent, lidar, brake, planner, info];
      aps = [
        { id: 0, name: "System", budget_pct: 20, usage_pct: round1(4.2 + rand() * 1.1), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: 0 },
        { id: 1, name: "SafetyBrake", budget_pct: 40, usage_pct: round1(1.4 + rand() * 0.6), critical_budget_ns: 5_000_000, critical_used_ns: 120_000, bankruptcies: 0 },
        { id: 2, name: "SensorPipeline", budget_pct: 25, usage_pct: round1(2.2 + rand() * 0.8), critical_budget_ns: 2_000_000, critical_used_ns: 0, bankruptcies: 0 },
        { id: 3, name: "Infotainment", budget_pct: 15, usage_pct: round1(6.1 + rand() * 1.4), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: this.apsBankruptcies }
      ];
      rigMetrics = {
        active_fault: "stall_reply",
        brake_loop_hz: round1(1000 / Math.max(20, this.stallDelayMs)),
        brake_last_latency_us: lastUs,
        brake_p50_us: Math.round(stallUs * 0.99),
        brake_p99_us: Math.round(stallUs * 1.12),
        deadline_misses: this.deadlineMisses,
        lidar_frames_total: this.lidarFramesTotal,
        resmgr_device: "/dev/lidar"
      };
    } else if (this.fault === "prio_inversion") {
      this.deadlineMisses += Math.max(1, Math.round(this.intervalMs / 50));
      this.lidarFramesTotal += 4;
      const lastUs = Math.round(52_000 + rand() * 34_000);

      const lidar: ProcessInfo = {
        pid: 201,
        ppid: 1,
        uid: 0,
        name: "lidar_resmgr",
        role: "resmgr",
        resmgr_path: "/dev/lidar",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 1, receive_queue: 0, reply_queue: 1 }],
        threads: [
          {
            tid: 1,
            name: "resmgr_worker",
            state: "MUTEX",
            policy: "RR",
            priority: 50,
            real_priority: 15,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("201:1", totalCapNs * 0.012),
            blocked: { kind: "sync", pid: 201, tid: 2, sync_id: "0x7f00_g_no_pi_lock" }
          },
          {
            tid: 2,
            name: "bg_calibration",
            state: "READY",
            policy: "RR",
            priority: 10,
            real_priority: 10,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("201:2", totalCapNs * 0.008),
            blocked: { kind: "none" }
          }
        ]
      };

      const brake: ProcessInfo = {
        pid: 202,
        ppid: 1,
        uid: 0,
        name: "brake_ctrl",
        role: "safety",
        aps_partition_id: 1,
        channels: [{ chid: 1, flags: 0x100, send_queue: 0, receive_queue: 0, reply_queue: 0 }],
        threads: [
          {
            tid: 1,
            name: "brake_loop_50hz",
            state: "REPLY",
            policy: "FIFO",
            priority: 50,
            real_priority: 50,
            last_cpu: 0,
            sutime_ns: this.bumpSutime("202:1", totalCapNs * 0.025),
            blocked: { kind: "connect", pid: 201, chid: 1, coid: 3, scoid: 1073741825 }
          }
        ]
      };

      const planner: ProcessInfo = {
        pid: 203,
        ppid: 1,
        uid: 0,
        name: "planner_node",
        role: "compute",
        resmgr_path: "/dev/planner",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 0, receive_queue: 1, reply_queue: 0 }],
        threads: [
          {
            tid: 1,
            name: "planner_main",
            state: "SEND",
            policy: "RR",
            priority: 30,
            real_priority: 30,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("203:1", totalCapNs * 0.015),
            blocked: { kind: "connect", pid: 201, chid: 1, coid: 4, scoid: 1073741826 }
          },
          {
            tid: 2,
            name: "planner_resmgr",
            state: "RECEIVE",
            policy: "RR",
            priority: 28,
            real_priority: 28,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("203:2", totalCapNs * 0.002),
            blocked: { kind: "channel", chid: 1 }
          }
        ]
      };

      const info: ProcessInfo = {
        pid: 204,
        ppid: 1,
        uid: 1000,
        name: "infotainment_hog",
        role: "noncritical",
        aps_partition_id: 3,
        channels: [],
        threads: [
          {
            tid: 1,
            name: "media_ui_loop",
            state: "RUNNING",
            policy: "RR",
            priority: 25,
            real_priority: 25,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("204:1", totalCapNs * (0.095 + rand() * 0.025)),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "shader_worker",
            state: "RUNNING",
            policy: "RR",
            priority: 25,
            real_priority: 25,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("204:2", totalCapNs * (0.048 + rand() * 0.01)),
            blocked: { kind: "none" }
          }
        ]
      };

      processes = [procnto, agent, lidar, brake, planner, info];
      aps = [
        { id: 0, name: "System", budget_pct: 20, usage_pct: round1(4.5 + rand() * 1.2), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: 0 },
        { id: 1, name: "SafetyBrake", budget_pct: 40, usage_pct: round1(3.8 + rand() * 1.1), critical_budget_ns: 5_000_000, critical_used_ns: 450_000, bankruptcies: 0 },
        { id: 2, name: "SensorPipeline", budget_pct: 25, usage_pct: round1(4.9 + rand() * 1.2), critical_budget_ns: 2_000_000, critical_used_ns: 210_000, bankruptcies: 0 },
        { id: 3, name: "Infotainment", budget_pct: 15, usage_pct: round1(14.1 + rand() * 0.8), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: this.apsBankruptcies }
      ];
      rigMetrics = {
        active_fault: "prio_inversion",
        brake_loop_hz: round1(14.8 + rand() * 3.5),
        brake_last_latency_us: lastUs,
        brake_p50_us: 61_400,
        brake_p99_us: Math.max(82_500, lastUs),
        deadline_misses: this.deadlineMisses,
        lidar_frames_total: this.lidarFramesTotal,
        resmgr_device: "/dev/lidar"
      };
    } else if (this.fault === "cpu_hog") {
      this.lidarFramesTotal += 12;
      if (this.faultTicks % 3 === 1) {
        this.apsBankruptcies += 1;
      }
      const lastUs = Math.round(195 + rand() * 145);

      const lidar: ProcessInfo = {
        pid: 201,
        ppid: 1,
        uid: 0,
        name: "lidar_resmgr",
        role: "resmgr",
        resmgr_path: "/dev/lidar",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 0, receive_queue: 0, reply_queue: 1 }],
        threads: [
          {
            tid: 1,
            name: "resmgr_worker",
            state: "RUNNING",
            policy: "RR",
            priority: 50,
            real_priority: 15,
            last_cpu: 1,
            sutime_ns: this.bumpSutime("201:1", totalCapNs * (0.065 + rand() * 0.015)),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "bg_calibration",
            state: "NANOSLEEP",
            policy: "RR",
            priority: 10,
            real_priority: 10,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("201:2", totalCapNs * 0.004),
            blocked: { kind: "none" }
          }
        ]
      };

      const brake: ProcessInfo = {
        pid: 202,
        ppid: 1,
        uid: 0,
        name: "brake_ctrl",
        role: "safety",
        aps_partition_id: 1,
        channels: [{ chid: 1, flags: 0x100, send_queue: 0, receive_queue: 0, reply_queue: 0 }],
        threads: [
          {
            tid: 1,
            name: "brake_loop_50hz",
            state: "REPLY",
            policy: "FIFO",
            priority: 50,
            real_priority: 50,
            last_cpu: 0,
            sutime_ns: this.bumpSutime("202:1", totalCapNs * (0.11 + rand() * 0.02)),
            blocked: { kind: "connect", pid: 201, chid: 1, coid: 3, scoid: 1073741825 }
          }
        ]
      };

      const planner: ProcessInfo = {
        pid: 203,
        ppid: 1,
        uid: 0,
        name: "planner_node",
        role: "compute",
        resmgr_path: "/dev/planner",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 0, receive_queue: 1, reply_queue: 0 }],
        threads: [
          {
            tid: 1,
            name: "planner_main",
            state: "READY",
            policy: "RR",
            priority: 30,
            real_priority: 30,
            last_cpu: 1,
            sutime_ns: this.bumpSutime("203:1", totalCapNs * (0.045 + rand() * 0.012)),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "planner_resmgr",
            state: "RECEIVE",
            policy: "RR",
            priority: 28,
            real_priority: 28,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("203:2", totalCapNs * 0.004),
            blocked: { kind: "channel", chid: 1 }
          }
        ]
      };

      const info: ProcessInfo = {
        pid: 204,
        ppid: 1,
        uid: 1000,
        name: "infotainment_hog",
        role: "noncritical",
        aps_partition_id: 3,
        channels: [],
        threads: [
          {
            tid: 1,
            name: "media_ui_loop",
            state: "RUNNING",
            policy: "RR",
            priority: 25,
            real_priority: 25,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("204:1", totalCapNs * 0.075),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "shader_worker",
            state: "READY",
            policy: "RR",
            priority: 25,
            real_priority: 25,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("204:2", totalCapNs * 0.074),
            blocked: { kind: "none" }
          }
        ]
      };

      processes = [procnto, agent, lidar, brake, planner, info];
      aps = [
        { id: 0, name: "System", budget_pct: 20, usage_pct: round1(4.9 + rand() * 1.1), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: 0 },
        { id: 1, name: "SafetyBrake", budget_pct: 40, usage_pct: round1(11.8 + rand() * 1.8), critical_budget_ns: 5_000_000, critical_used_ns: 620_000, bankruptcies: 0 },
        { id: 2, name: "SensorPipeline", budget_pct: 25, usage_pct: round1(11.4 + rand() * 1.6), critical_budget_ns: 2_000_000, critical_used_ns: 180_000, bankruptcies: 0 },
        { id: 3, name: "Infotainment", budget_pct: 15, usage_pct: round1(14.8 + rand() * 0.2), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: this.apsBankruptcies }
      ];
      rigMetrics = {
        active_fault: "cpu_hog",
        brake_loop_hz: round1(49.8 + rand() * 0.3),
        brake_last_latency_us: lastUs,
        brake_p50_us: 235,
        brake_p99_us: Math.max(385, lastUs),
        deadline_misses: this.deadlineMisses,
        lidar_frames_total: this.lidarFramesTotal,
        resmgr_device: "/dev/lidar"
      };
    } else {
      // Healthy baseline ("none") demonstrating active QNX Priority Inheritance (15 -> 50)
      this.lidarFramesTotal += 13;
      const lastUs = Math.round(135 + rand() * 115);

      const lidar: ProcessInfo = {
        pid: 201,
        ppid: 1,
        uid: 0,
        name: "lidar_resmgr",
        role: "resmgr",
        resmgr_path: "/dev/lidar",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 0, receive_queue: 0, reply_queue: 1 }],
        threads: [
          {
            tid: 1,
            name: "resmgr_worker",
            state: "RUNNING",
            policy: "RR",
            priority: 50,
            real_priority: 15,
            last_cpu: 1,
            sutime_ns: this.bumpSutime("201:1", totalCapNs * (0.068 + rand() * 0.015)),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "bg_calibration",
            state: "NANOSLEEP",
            policy: "RR",
            priority: 10,
            real_priority: 10,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("201:2", totalCapNs * 0.004),
            blocked: { kind: "none" }
          }
        ]
      };

      const brake: ProcessInfo = {
        pid: 202,
        ppid: 1,
        uid: 0,
        name: "brake_ctrl",
        role: "safety",
        aps_partition_id: 1,
        channels: [{ chid: 1, flags: 0x100, send_queue: 0, receive_queue: 0, reply_queue: 0 }],
        threads: [
          {
            tid: 1,
            name: "brake_loop_50hz",
            state: "REPLY",
            policy: "FIFO",
            priority: 50,
            real_priority: 50,
            last_cpu: 0,
            sutime_ns: this.bumpSutime("202:1", totalCapNs * (0.115 + rand() * 0.018)),
            blocked: { kind: "connect", pid: 201, chid: 1, coid: 3, scoid: 1073741825 }
          }
        ]
      };

      const planner: ProcessInfo = {
        pid: 203,
        ppid: 1,
        uid: 0,
        name: "planner_node",
        role: "compute",
        resmgr_path: "/dev/planner",
        aps_partition_id: 2,
        channels: [{ chid: 1, flags: 0x300, send_queue: 0, receive_queue: 1, reply_queue: 0 }],
        threads: [
          {
            tid: 1,
            name: "planner_main",
            state: this.seq % 2 === 0 ? "SEND" : "READY",
            policy: "RR",
            priority: 30,
            real_priority: 30,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("203:1", totalCapNs * (0.048 + rand() * 0.012)),
            blocked:
              this.seq % 2 === 0
                ? { kind: "connect", pid: 201, chid: 1, coid: 4, scoid: 1073741826 }
                : { kind: "none" }
          },
          {
            tid: 2,
            name: "planner_resmgr",
            state: "RECEIVE",
            policy: "RR",
            priority: 28,
            real_priority: 28,
            last_cpu: 2,
            sutime_ns: this.bumpSutime("203:2", totalCapNs * 0.003),
            blocked: { kind: "channel", chid: 1 }
          }
        ]
      };

      const info: ProcessInfo = {
        pid: 204,
        ppid: 1,
        uid: 1000,
        name: "infotainment_hog",
        role: "noncritical",
        aps_partition_id: 3,
        channels: [],
        threads: [
          {
            tid: 1,
            name: "media_ui_loop",
            state: "RUNNING",
            policy: "RR",
            priority: 12,
            real_priority: 12,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("204:1", totalCapNs * (0.042 + rand() * 0.012)),
            blocked: { kind: "none" }
          },
          {
            tid: 2,
            name: "shader_worker",
            state: "NANOSLEEP",
            policy: "RR",
            priority: 12,
            real_priority: 12,
            last_cpu: 3,
            sutime_ns: this.bumpSutime("204:2", totalCapNs * 0.015),
            blocked: { kind: "none" }
          }
        ]
      };

      processes = [procnto, agent, lidar, brake, planner, info];
      aps = [
        { id: 0, name: "System", budget_pct: 20, usage_pct: round1(4.4 + rand() * 0.9), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: 0 },
        { id: 1, name: "SafetyBrake", budget_pct: 40, usage_pct: round1(11.6 + rand() * 1.4), critical_budget_ns: 5_000_000, critical_used_ns: 410_000, bankruptcies: 0 },
        { id: 2, name: "SensorPipeline", budget_pct: 25, usage_pct: round1(11.9 + rand() * 1.5), critical_budget_ns: 2_000_000, critical_used_ns: 140_000, bankruptcies: 0 },
        { id: 3, name: "Infotainment", budget_pct: 15, usage_pct: round1(5.8 + rand() * 1.2), critical_budget_ns: 0, critical_used_ns: 0, bankruptcies: this.apsBankruptcies }
      ];
      rigMetrics = {
        active_fault: "none",
        brake_loop_hz: round1(49.9 + rand() * 0.2),
        brake_last_latency_us: lastUs,
        brake_p50_us: 172,
        brake_p99_us: Math.max(268, lastUs),
        deadline_misses: this.deadlineMisses,
        lidar_frames_total: this.lidarFramesTotal,
        resmgr_device: "/dev/lidar"
      };
    }

    const snap: SnapshotMessage = {
      v: 1,
      type: "snapshot",
      seq: this.seq,
      ts_ns: tsNs,
      host: {
        arch: "aarch64le",
        qnx_ver: "8.0.0",
        kernel: "procnto-smp-instr",
        cpus,
        aps_enabled: true,
        procfs_scope: "full",
        source_mode: this.sourceMode,
        resmgr_path: "/dev/qnxlens"
      },
      processes,
      aps,
      rig_metrics: rigMetrics
    };
    this.lastSnapshot = snap;
    return snap;
  }
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

/**
 * Starts a real TCP NDJSON server speaking the exact QNX-Lens v1 wire protocol
 * (`SnapshotMessage`, `TraceSummaryMessage`, `CommandAckMessage`, `HostCommand`).
 */
export async function startTcpServer(
  port = 9876,
  host = "127.0.0.1",
  options: MockTargetOptions = {}
): Promise<TcpMockServerHandle> {
  const target = new QnxMockTarget(options);
  const clients = new Set<net.Socket>();

  const broadcastLine = (obj: unknown) => {
    const line = `${JSON.stringify(obj)}\n`;
    for (const sock of clients) {
      if (!sock.destroyed && sock.writable) {
        sock.write(line);
      }
    }
  };

  target.on("snapshot", (snap: SnapshotMessage) => broadcastLine(snap));
  target.on("trace", (trace: TraceSummaryMessage) => broadcastLine(trace));

  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    clients.add(socket);

    // Push current snapshot immediately on connect
    const initial = target.getSnapshot();
    if (!socket.destroyed && socket.writable) {
      socket.write(`${JSON.stringify(initial)}\n`);
    }

    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length > 0) {
          try {
            const raw = JSON.parse(line) as Record<string, unknown>;
            const ack = target.handleCommand(raw);
            if (!socket.destroyed && socket.writable) {
              socket.write(`${JSON.stringify(ack)}\n`);
            }
          } catch (err) {
            const ack: CommandAckMessage = {
              v: 1,
              type: "ack",
              id: "parse_error",
              ok: false,
              message: err instanceof Error ? err.message : "invalid_json"
            };
            if (!socket.destroyed && socket.writable) {
              socket.write(`${JSON.stringify(ack)}\n`);
            }
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    socket.on("close", () => {
      clients.delete(socket);
    });
    socket.on("error", () => {
      clients.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  target.start();
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;

  return {
    server,
    target,
    port: actualPort,
    host,
    close: async () => {
      target.stop();
      for (const sock of clients) {
        sock.destroy();
      }
      clients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

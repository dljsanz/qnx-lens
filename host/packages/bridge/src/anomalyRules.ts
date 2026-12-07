import {
  DiagnosisResult,
  EnrichedTelemetry,
  EvidenceRef
} from "@qnx-lens/shared";
import { buildFixPatches } from "./fixPatches.js";

const MAX_EVIDENCE_REFS = 16;

/**
 * Collects concrete pid/tid/chid/coid/state references backing the diagnosis:
 * deadlock-cycle edges first, then starved clients, priority-inversion waiter/holder,
 * reply-stall client/worker, PI boosts, and the safety thread.
 */
export function buildEvidenceRefs(telemetry: EnrichedTelemetry): EvidenceRef[] {
  const { snapshot, graph, piEvents, anomalies } = telemetry;
  const procByPid = new Map(snapshot.processes.map((p) => [p.pid, p]));
  const refs: EvidenceRef[] = [];
  const seen = new Set<string>();

  const threadState = (pid: number, tid?: number): string | undefined => {
    if (tid === undefined) return undefined;
    return procByPid.get(pid)?.threads.find((t) => t.tid === tid)?.state;
  };
  const push = (ref: EvidenceRef) => {
    const key = `${ref.pid}:${ref.tid ?? "-"}:${ref.chid ?? "-"}:${ref.state ?? "-"}:${ref.label}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };

  // 1. Deadlock cycle edges, then clients starved by the cycle
  const cyclePids = new Set(graph.deadlocks.flatMap((d) => d.pids));
  for (const e of graph.edges.filter((edge) => edge.inDeadlock)) {
    push({
      label: `${e.fromName} ${e.state}-blocked on ${e.toName} (deadlock cycle)`,
      pid: e.fromPid,
      tid: e.fromTid,
      chid: e.chid,
      ...(e.coid !== undefined ? { coid: e.coid } : {}),
      processName: e.fromName,
      state: e.state
    });
  }
  for (const e of graph.edges.filter((edge) => !edge.inDeadlock && cyclePids.has(edge.toPid))) {
    push({
      label: `${e.fromName} starved, ${e.state}-blocked on ${e.toName}`,
      pid: e.fromPid,
      tid: e.fromTid,
      chid: e.chid,
      ...(e.coid !== undefined ? { coid: e.coid } : {}),
      processName: e.fromName,
      state: e.state
    });
  }

  for (const anomaly of anomalies) {
    const ev = anomaly.evidence as Record<string, unknown>;
    if (anomaly.kind === "PRIORITY_INVERSION") {
      const waiter = ev.waiter as { pid: number; tid: number; effectivePrio: number } | undefined;
      const holder = ev.holder as { pid: number; tid: number; effectivePrio: number; state: string } | undefined;
      const syncId = typeof ev.syncId === "string" ? ev.syncId : "mutex";
      if (waiter) {
        push({
          label: `Waiter at prio ${waiter.effectivePrio} blocked on ${syncId}`,
          pid: waiter.pid,
          tid: waiter.tid,
          processName: procByPid.get(waiter.pid)?.name,
          state: threadState(waiter.pid, waiter.tid) ?? "MUTEX"
        });
      }
      if (holder) {
        push({
          label: `Lock owner left at prio ${holder.effectivePrio} (no inheritance)`,
          pid: holder.pid,
          tid: holder.tid,
          processName: procByPid.get(holder.pid)?.name,
          state: holder.state
        });
      }
      for (const p of (ev.preemptors as Array<{ pid: number; tid: number; name: string; priority: number }> | undefined) ?? []) {
        push({
          label: `Preempting the lock owner at prio ${p.priority}`,
          pid: p.pid,
          tid: p.tid,
          processName: p.name,
          state: threadState(p.pid, p.tid) ?? "RUNNING"
        });
      }
    } else if (anomaly.kind === "RESMGR_STALL") {
      const clientPid = typeof ev.clientPid === "number" ? ev.clientPid : undefined;
      const serverPid = typeof ev.serverPid === "number" ? ev.serverPid : undefined;
      if (clientPid !== undefined && serverPid !== undefined) {
        const edge = graph.edges.find((e) => e.fromPid === clientPid && e.toPid === serverPid);
        push({
          label: `${procByPid.get(clientPid)?.name ?? clientPid} waiting for MsgReply`,
          pid: clientPid,
          ...(edge ? { tid: edge.fromTid, chid: edge.chid } : {}),
          ...(edge?.coid !== undefined ? { coid: edge.coid } : {}),
          processName: procByPid.get(clientPid)?.name,
          state: edge?.state ?? "REPLY"
        });
      }
      if (serverPid !== undefined) {
        const workerTid = typeof ev.workerTid === "number" ? ev.workerTid : undefined;
        push({
          label: `Resource manager worker holding the reply`,
          pid: serverPid,
          ...(workerTid !== undefined ? { tid: workerTid } : {}),
          processName: procByPid.get(serverPid)?.name,
          state: typeof ev.workerState === "string" ? ev.workerState : threadState(serverPid, workerTid)
        });
      }
    } else if (anomaly.kind === "APS_SATURATION") {
      for (const pid of anomaly.involvedPids) {
        push({
          label: `In saturated APS partition ${String(ev.partitionName ?? "")}`.trim(),
          pid,
          processName: procByPid.get(pid)?.name
        });
      }
    }
  }

  // 2. Priority inheritance boosts (priority > real_priority)
  for (const pi of piEvents) {
    push({
      label: `PI boost ${pi.basePrio} -> ${pi.effectivePrio}${pi.causedByName ? ` from ${pi.causedByName}` : ""}`,
      pid: pi.pid,
      tid: pi.tid,
      processName: pi.processName,
      state: threadState(pi.pid, pi.tid)
    });
  }

  // 3. Safety thread when a deadline is being missed
  if (anomalies.some((a) => a.kind === "DEADLINE_MISS")) {
    const brake = snapshot.processes.find((p) => p.role === "safety" || p.name === "brake_ctrl");
    const brakeThread = brake?.threads[0];
    if (brake && brakeThread) {
      push({
        label: `Safety loop at ${snapshot.rig_metrics.brake_last_latency_us} us (budget 20000 us)`,
        pid: brake.pid,
        tid: brakeThread.tid,
        ...(brakeThread.blocked.chid !== undefined ? { chid: brakeThread.blocked.chid } : {}),
        ...(brakeThread.blocked.coid !== undefined ? { coid: brakeThread.blocked.coid } : {}),
        processName: brake.name,
        state: brakeThread.state
      });
    }
  }

  return refs.slice(0, MAX_EVIDENCE_REFS);
}

/**
 * Zero-API-key deterministic QNX 8.0 microkernel root-cause diagnosis engine.
 * Synthesizes concrete evidence chains, QNX Neutrino mechanisms, C fix snippets,
 * verification steps, evidence references and applyable fix patches.
 */
export function diagnoseDeterministic(
  telemetry: EnrichedTelemetry,
  question?: string
): DiagnosisResult {
  const core = diagnoseCore(telemetry, question);
  return {
    ...core,
    evidenceRefs: buildEvidenceRefs(telemetry),
    fixPatches: buildFixPatches(telemetry)
  };
}

function diagnoseCore(
  telemetry: EnrichedTelemetry,
  question?: string
): DiagnosisResult {
  const generatedAt = new Date().toISOString();
  const { snapshot, graph, piEvents, anomalies, latestTrace } = telemetry;

  const deadlockAnomaly = anomalies.find((a) => a.kind === "IPC_DEADLOCK");
  const prioInvAnomaly = anomalies.find((a) => a.kind === "PRIORITY_INVERSION");
  const stallAnomaly = anomalies.find((a) => a.kind === "RESMGR_STALL");
  const apsAnomaly = anomalies.find((a) => a.kind === "APS_SATURATION");
  const deadlineAnomaly = anomalies.find((a) => a.kind === "DEADLINE_MISS");

  const traceNote = latestTrace
    ? `Latest tracelogger burst (${latestTrace.duration_ms}ms): IPC p99=${latestTrace.ipc_latency_us.p99.toFixed(1)}us, max=${latestTrace.ipc_latency_us.max.toFixed(1)}us, ${latestTrace.context_switches} context switches.`
    : "No tracelogger burst captured yet; run POST /api/trace/capture for microsecond-level kernel event histograms.";

  const questionSuffix = question?.trim() ? ` [Addressing query: "${question.trim()}"]` : "";

  // 1. IPC_DEADLOCK (highest severity)
  if (deadlockAnomaly || graph.deadlocks.length > 0) {
    const cycle = graph.deadlocks[0];
    const cyclePath = cycle ? [...cycle.names, cycle.names[0]].join(" -> ") : "lidar_resmgr -> planner_node -> lidar_resmgr";
    const cycleEdgeDesc = cycle
      ? cycle.edges.map((e) => `${e.from} --[${e.state} chid=${e.chid}]--> ${e.to}`).join(" | ")
      : "lidar_resmgr --[REPLY]--> planner_node | planner_node --[SEND]--> lidar_resmgr";

    const starved = graph.edges.filter((e) => !e.inDeadlock && cycle?.pids.includes(e.toPid));
    const evidenceChain = [
      `Tarjan SCC Wait-For Graph detected a ${cycle?.pids.length ?? 2}-process circular dependency: ${cyclePath}.`,
      `Blocking edges via DCMD_PROC_TIDSTATUS: ${cycleEdgeDesc}.`,
      ...(starved.length > 0
        ? [
            `Safety cascade: ${starved.map((s) => `${s.fromName} (pid ${s.fromPid}, prio ${s.clientPrio}, ${s.state})`).join(", ")} is permanently starved waiting on the deadlocked server.`
          ]
        : []),
      `Rig metrics: brake_loop_hz=${snapshot.rig_metrics.brake_loop_hz} Hz, brake_last_latency_us=${snapshot.rig_metrics.brake_last_latency_us} us, deadline_misses=${snapshot.rig_metrics.deadline_misses}.`,
      traceNote
    ];

    return {
      generatedAt,
      engine: "deterministic",
      severity: "critical",
      headline: `Circular QNX Synchronous IPC Deadlock: ${cyclePath}${questionSuffix}`,
      rootCause:
        `A synchronous MsgSend/MsgReply cycle formed between ${cycle?.names.join(" and ") ?? "lidar_resmgr and planner_node"}. ` +
        `Both resource managers entered blocked IPC states (STATE_SEND / STATE_REPLY) waiting on each other while holding pending client rcvids, ` +
        `which transitively freezes safety-critical brake_ctrl (prio 50 FIFO) with 0 Hz throughput.`,
      qnxMechanism:
        "QNX Neutrino MsgSend() is strictly synchronous and blocks the calling thread in STATE_SEND (until MsgReceive) and STATE_REPLY (until MsgReply). " +
        "Unlike Linux sockets, circular synchronous MsgSend across single-threaded dispatch loops creates an unbreakable microkernel Wait-For cycle even when Priority Inheritance boosts both servers to priority 50.",
      evidenceChain,
      recommendedFixC: [
        "/* Fix 1: Enforce a strict DAG call hierarchy OR deliver async updates via MsgSendPulse() */",
        "#include <sys/neutrino.h>",
        "",
        "/* In lidar_resmgr.c: NEVER synchronously open/read /dev/planner inside lidar_io_read() */",
        "static int notify_planner_async(int planner_coid, int32_t frame_seq) {",
        "    /* Non-blocking pulse breaks the synchronous REPLY wait cycle */",
        "    return MsgSendPulse(planner_coid, -1, _PULSE_CODE_MINAVAIL + 1, frame_seq);",
        "}",
        "",
        "/* Fix 2: Guard any unavoidable client MsgSend with TimerTimeout() */",
        "uint64_t nsec = 5000000ULL; /* 5 ms hard IPC bound */",
        "TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL, &nsec, NULL);"
      ].join("\n"),
      verificationSteps: [
        "Clear the fault (POST /api/fault/clear) or deploy the MsgSendPulse / TimerTimeout fix to lidar_resmgr.",
        "Verify GET /api/anomalies returns deadlocks: [] and zero IPC_DEADLOCK items.",
        "Confirm brake_ctrl returns to ~50 Hz with brake_last_latency_us < 500 us and no new deadline misses.",
        "Capture a 1000ms tracelogger burst (POST /api/trace/capture) and confirm IPC p99 latency drops below 1 ms."
      ]
    };
  }

  // 2. PRIORITY_INVERSION
  if (prioInvAnomaly) {
    const ev = prioInvAnomaly.evidence as {
      waiter?: { pid: number; tid: number; name?: string; effectivePrio: number; basePrio: number };
      holder?: { pid: number; tid: number; name?: string; effectivePrio: number; basePrio: number; state: string };
      syncId?: string;
      preemptors?: Array<{ name: string; priority: number }>;
      upstreamClients?: Array<{ name: string; priority: number }>;
    };
    const waiterLabel = `${ev.waiter?.name ?? "resmgr_worker"} (tid ${ev.waiter?.tid ?? 1}, eff prio ${ev.waiter?.effectivePrio ?? 50})`;
    const holderLabel = `${ev.holder?.name ?? "bg_calibration"} (tid ${ev.holder?.tid ?? 2}, prio ${ev.holder?.effectivePrio ?? 10}, state ${ev.holder?.state ?? "READY"})`;
    const preemptorLabel =
      ev.preemptors && ev.preemptors.length > 0
        ? ev.preemptors.map((p) => `${p.name} (prio ${p.priority})`).join(", ")
        : "medium-priority CPU-bound thread";

    return {
      generatedAt,
      engine: "deterministic",
      severity: "critical",
      headline: `Unmitigated Priority Inversion on ${ev.syncId ?? "g_no_pi_lock"} Starving Safety Brake${questionSuffix}`,
      rootCause:
        `QNX IPC Priority Inheritance correctly boosted lidar_resmgr:${waiterLabel} from base priority ${ev.waiter?.basePrio ?? 15} to ${ev.waiter?.effectivePrio ?? 50} while serving brake_ctrl. ` +
        `However, ${waiterLabel} blocked in STATE_MUTEX on a non-PI mutex (${ev.syncId ?? "g_no_pi_lock"}) held by low-priority ${holderLabel}. ` +
        `Because the mutex lacks PTHREAD_PRIO_INHERIT, ${holderLabel} stayed at priority ${ev.holder?.effectivePrio ?? 10} and was preempted by medium-priority ${preemptorLabel}.`,
      qnxMechanism:
        "In QNX 8.0, synchronous MsgSend/MsgReply automatically propagates client priority to the server thread, " +
        "and POSIX mutexes initialized with default attributes on QNX may still behave as non-PI unless explicitly configured with PTHREAD_PRIO_INHERIT (or when using custom/legacy spin/no-PI locks). " +
        "Once the inheritance chain breaks at a non-PI sync object, any intermediate-priority thread causes unbounded priority inversion.",
      evidenceChain: [
        `Upstream safety client: ${(ev.upstreamClients ?? [{ name: "brake_ctrl", priority: 50 }]).map((c) => `${c.name} (prio ${c.priority} FIFO)`).join(", ")} is REPLY-blocked on lidar_resmgr.`,
        `IPC PI succeeded on server worker: ${waiterLabel} boosted from base ${ev.waiter?.basePrio ?? 15} -> ${ev.waiter?.effectivePrio ?? 50}.`,
        `PI chain broke at STATE_MUTEX (${ev.syncId ?? "g_no_pi_lock"}): holder ${holderLabel} received 0 priority boost.`,
        `Preemptor active: ${preemptorLabel} is RUNNING and starving ${holderLabel}.`,
        `Rig impact: brake_loop_hz=${snapshot.rig_metrics.brake_loop_hz} Hz, brake_last_latency_us=${snapshot.rig_metrics.brake_last_latency_us} us, deadline_misses=${snapshot.rig_metrics.deadline_misses}.`,
        traceNote
      ],
      recommendedFixC: [
        "/* Initialize mutex with PTHREAD_PRIO_INHERIT so QNX kernel propagates prio 50 to lock owner */",
        "#include <pthread.h>",
        "",
        "static pthread_mutex_t g_calib_lock;",
        "",
        "int init_pi_mutex(void) {",
        "    pthread_mutexattr_t attr;",
        "    pthread_mutexattr_init(&attr);",
        "    pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT);",
        "    int rc = pthread_mutex_init(&g_calib_lock, &attr);",
        "    pthread_mutexattr_destroy(&attr);",
        "    return rc;",
        "}",
        "/* Also minimize critical-section CPU work inside bg_calibration_worker() */"
      ].join("\n"),
      verificationSteps: [
        "Replace PTHREAD_MUTEX_INITIALIZER on g_no_pi_lock with init_pi_mutex() using PTHREAD_PRIO_INHERIT (or clear fault in Chaos Lab).",
        "Confirm in Thread Matrix that lock holder bg_calibration temporarily inherits priority 50 whenever lidar_resmgr contends on the mutex.",
        "Verify GET /api/anomalies clears PRIORITY_INVERSION and DEADLINE_MISS.",
        "Confirm brake_ctrl p99 latency drops from >50 ms back under 500 us."
      ]
    };
  }

  // 3. RESMGR_STALL
  if (stallAnomaly) {
    const ev = stallAnomaly.evidence as {
      serverName?: string;
      resmgrPath?: string;
      workerState?: string;
      clientName?: string;
      clientPrio?: number;
      queuedSenders?: string[];
      brakeLastLatencyUs?: number;
    };
    const ms = ((ev.brakeLastLatencyUs ?? snapshot.rig_metrics.brake_last_latency_us) / 1000).toFixed(1);

    return {
      generatedAt,
      engine: "deterministic",
      severity: stallAnomaly.severity === "critical" ? "critical" : "warning",
      headline: `Resource Manager Reply Stall on ${ev.resmgrPath ?? "/dev/lidar"} (${ms} ms)${questionSuffix}`,
      rootCause:
        `${ev.serverName ?? "lidar_resmgr"} is holding an open MsgReply to ${ev.clientName ?? "brake_ctrl"} (prio ${ev.clientPrio ?? 50}) ` +
        `while its worker thread sits in ${ev.workerState ?? "NANOSLEEP"}. Because the resource manager uses a single-threaded dispatch loop, ` +
        `both the REPLY-blocked safety client and queued SEND clients (${(ev.queuedSenders ?? ["planner_node"]).join(", ") || "none"}) experience ${ms} ms head-of-line blocking.`,
      qnxMechanism:
        "In a QNX resource manager (dispatch_create / dispatch_block / io_read), the client remains blocked in STATE_REPLY until MsgReply() is called. " +
        "Sleeping or doing slow synchronous I/O inside an io_read handler stalls the entire channel and wastes the inherited real-time priority (prio 50) while sleeping.",
      evidenceChain: [
        `${ev.clientName ?? "brake_ctrl"} (prio ${ev.clientPrio ?? 50}) is STATE_REPLY blocked on ${ev.serverName ?? "lidar_resmgr"} (${ev.resmgrPath ?? "/dev/lidar"}).`,
        `Server worker is in ${ev.workerState ?? "NANOSLEEP"} with inherited priority 50 (base 15).`,
        `Brake latency spiked to ${snapshot.rig_metrics.brake_last_latency_us} us (50 Hz budget is 20,000 us), loop dropped to ${snapshot.rig_metrics.brake_loop_hz} Hz.`,
        `Total deadline misses: ${snapshot.rig_metrics.deadline_misses}.`,
        traceNote
      ],
      recommendedFixC: [
        "/* Fix 1: Never block/sleep inside io_read(); serve cached latest frame in O(1) */",
        "/* Fix 2: Use QNX thread_pool_create() for multi-threaded resource manager dispatch */",
        "#include <sys/dispatch.h>",
        "",
        "thread_pool_attr_t pool_attr;",
        "memset(&pool_attr, 0, sizeof(pool_attr));",
        "pool_attr.handle = dpp;",
        "pool_attr.context_alloc = dispatch_context_alloc;",
        "pool_attr.block_func = dispatch_block;",
        "pool_attr.unblock_func = dispatch_unblock;",
        "pool_attr.handler_func = dispatch_handler;",
        "pool_attr.context_free = dispatch_context_free;",
        "pool_attr.lo_water = 2; pool_attr.hi_water = 4; pool_attr.maximum = 8;",
        "thread_pool_t *tpp = thread_pool_create(&pool_attr, POOL_FLAG_EXIT_SELF);",
        "thread_pool_start(tpp);"
      ].join("\n"),
      verificationSteps: [
        "Clear stall_reply fault (POST /api/fault/clear) or remove blocking usleep() from lidar_io_read().",
        "Verify lidar_resmgr reply_queue drains to <= 1 and worker thread no longer lingers in NANOSLEEP while holding an rcvid.",
        "Confirm brake_ctrl returns to 50 Hz with latency < 500 us and RESMGR_STALL clears from GET /api/anomalies."
      ]
    };
  }

  // 4. APS_SATURATION (e.g. cpu_hog showcasing QNX APS isolation!)
  if (apsAnomaly) {
    const ev = apsAnomaly.evidence as {
      partitionName?: string;
      budgetPct?: number;
      usagePct?: number;
      bankruptcies?: number;
      safetyProtected?: boolean;
    };
    const isProtected = ev.safetyProtected ?? (snapshot.rig_metrics.brake_last_latency_us < 20_000);

    return {
      generatedAt,
      engine: "deterministic",
      severity: isProtected ? "warning" : "critical",
      headline: isProtected
        ? `APS Partition '${ev.partitionName ?? "Infotainment"}' Throttled at ${ev.budgetPct ?? 15}% — SafetyBrake Isolated!${questionSuffix}`
        : `APS Partition '${ev.partitionName ?? "Infotainment"}' Saturated with RT Impact${questionSuffix}`,
      rootCause:
        `Non-critical workload (${apsAnomaly.involvedNames.join(", ") || "infotainment_hog"}) saturated the '${ev.partitionName ?? "Infotainment"}' ` +
        `Adaptive Partitioning Scheduler (APS) partition at ${(ev.usagePct ?? 15).toFixed(1)}% / ${ev.budgetPct ?? 15}% budget (bankruptcies: ${ev.bankruptcies ?? 0}). ` +
        (isProtected
          ? `QNX APS successfully enforced strict CPU budget isolation: SafetyBrake maintained ${snapshot.rig_metrics.brake_loop_hz} Hz at ${snapshot.rig_metrics.brake_last_latency_us} us latency with zero new deadline misses!`
          : `SafetyBrake experienced latency degradation (${snapshot.rig_metrics.brake_last_latency_us} us) — check partition budgets and critical time configuration.`),
      qnxMechanism:
        "QNX 8.0 Adaptive Partitioning Scheduler (SCHED_APS) guarantees minimum CPU budgets per partition over a sliding window (default 100 ms). " +
        "When a non-critical partition attempts to hog 100% CPU under load, APS caps it to its configured percentage (15%) while SafetyBrake (40%) and SensorPipeline (25%) keep their guaranteed real-time CPU headroom.",
      evidenceChain: [
        `Partition '${ev.partitionName ?? "Infotainment"}': usage=${(ev.usagePct ?? 15).toFixed(1)}% vs budget=${ev.budgetPct ?? 15}% (bankruptcies=${ev.bankruptcies ?? 0}).`,
        `Processes inside saturated partition: ${apsAnomaly.involvedNames.join(", ") || "infotainment_hog"}.`,
        `SafetyBrake partition health: brake_loop_hz=${snapshot.rig_metrics.brake_loop_hz} Hz, brake_last_latency_us=${snapshot.rig_metrics.brake_last_latency_us} us, p99=${snapshot.rig_metrics.brake_p99_us} us.`,
        traceNote
      ],
      recommendedFixC: [
        "/* Audit / tune APS partition budgets and critical time via SchedCtl() */",
        "#include <sys/sched_aps.h>",
        "",
        "sched_aps_modify_parms mod;",
        "APS_INIT_DATA(&mod);",
        "mod.id = 3; /* Infotainment partition ID */",
        "mod.new_budget_percent = 10; /* Tighten non-critical cap if thermal budget requires */",
        "mod.new_critical_budget_ms = 0; /* Never allow non-critical workloads critical time */",
        "SchedCtl(SCHED_APS_MODIFY_PARTITION, &mod, sizeof(mod));"
      ].join("\n"),
      verificationSteps: [
        "Clear cpu_hog fault (POST /api/fault/clear) or throttle runaway media/shader threads in infotainment_hog.",
        "Verify Infotainment APS usage drops well below 15% on GET /api/aps.",
        "Confirm SafetyBrake remained at ~50 Hz throughout the CPU saturation event."
      ]
    };
  }

  // 5. DEADLINE_MISS standalone fallback
  if (deadlineAnomaly) {
    return {
      generatedAt,
      engine: "deterministic",
      severity: "critical",
      headline: `50Hz Safety Brake Deadline Violation (${(snapshot.rig_metrics.brake_last_latency_us / 1000).toFixed(1)} ms)${questionSuffix}`,
      rootCause:
        `brake_ctrl exceeded its 20.0 ms real-time deadline (last: ${snapshot.rig_metrics.brake_last_latency_us} us, p99: ${snapshot.rig_metrics.brake_p99_us} us, loop: ${snapshot.rig_metrics.brake_loop_hz} Hz).`,
      qnxMechanism:
        "Safety control loops on QNX 8.0 require FIFO scheduling (priority >= 50), deterministic IPC endpoints, and CLOCK_MONOTONIC + TIMER_ABSTIME timers to prevent drift and jitter.",
      evidenceChain: [
        `brake_last_latency_us=${snapshot.rig_metrics.brake_last_latency_us} us > 20,000 us budget.`,
        `brake_p99_us=${snapshot.rig_metrics.brake_p99_us} us, deadline_misses=${snapshot.rig_metrics.deadline_misses}.`,
        traceNote
      ],
      recommendedFixC: [
        "/* Use absolute monotonic timers in brake_ctrl.c to eliminate period drift */",
        "struct timespec next;",
        "clock_gettime(CLOCK_MONOTONIC, &next);",
        "next.tv_nsec += 20000000L; /* 50 Hz = 20 ms */",
        "clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next, NULL);"
      ].join("\n"),
      verificationSteps: [
        "Capture a kernel trace burst (POST /api/trace/capture) to inspect scheduling preemption and IPC latency.",
        "Verify brake_last_latency_us returns below 500 us and deadline_misses stops incrementing."
      ]
    };
  }

  // 6. Healthy baseline (showcase QNX automatic Priority Inheritance!)
  const piSummary =
    piEvents.length > 0
      ? piEvents
          .map(
            (e) =>
              `${e.processName}:tid${e.tid} boosted ${e.basePrio} -> ${e.effectivePrio} (+${e.boostDelta} via ${e.causedByName ?? "IPC client"})`
          )
          .join("; ")
      : "No active priority boosts at this exact sample.";

  return {
    generatedAt,
    engine: "deterministic",
    severity: "healthy",
    headline: `QNX 8.0 Microkernel Healthy — 50Hz Brake Nominal & Priority Inheritance Active${questionSuffix}`,
    rootCause:
      `All ${snapshot.processes.length} monitored QNX 8.0 processes are healthy with zero IPC deadlocks, zero unmitigated priority inversions, and zero active deadline misses. ` +
      `QNX automatic IPC Priority Inheritance is actively protecting the real-time path (${piSummary}).`,
    qnxMechanism:
      "When high-priority brake_ctrl (prio 50 FIFO) sends a synchronous MsgSend() to lower-priority lidar_resmgr (base prio 15 RR), " +
      "the QNX Neutrino microkernel transparently boosts lidar_resmgr's effective priority to 50 until MsgReply() completes, preventing priority inversion without user-space boilerplate.",
    evidenceChain: [
      `Active fault: ${snapshot.rig_metrics.active_fault} | Source: ${snapshot.host.source_mode} (${snapshot.host.kernel}, QNX ${snapshot.host.qnx_ver}, ${snapshot.host.cpus} CPUs).`,
      `Priority Inheritance telemetry (priority > real_priority): ${piSummary}.`,
      `Brake real-time metrics: ${snapshot.rig_metrics.brake_loop_hz} Hz, last=${snapshot.rig_metrics.brake_last_latency_us} us, p99=${snapshot.rig_metrics.brake_p99_us} us.`,
      `APS partitions: ${snapshot.aps.map((p) => `${p.name} ${p.usage_pct.toFixed(1)}%/${p.budget_pct}%`).join(", ")}.`,
      traceNote
    ],
    recommendedFixC: [
      "/* System is healthy! Optional: inject a Chaos Lab fault to observe live QNX 8.0 detection: */",
      "/*   1. ipc_deadlock   -> catches circular MsgSend/MsgReply cycle via Tarjan SCC */",
      "/*   2. prio_inversion -> catches non-PI mutex breaking priority inheritance */",
      "/*   3. stall_reply    -> catches STATE_REPLY head-of-line blocking */",
      "/*   4. cpu_hog        -> proves APS isolates SafetyBrake at 50 Hz under 100% Infotainment load */"
    ].join("\n"),
    verificationSteps: [
      "Monitor live Priority Inheritance badges (15 -> 50 ↑ PI) on the IPC Wait-For graph.",
      "Optionally trigger a Chaos Lab scenario to validate real-time anomaly detection and automated recovery."
    ]
  };
}

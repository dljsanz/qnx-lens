import {
  AnomalyItem,
  DeadlockCycle,
  IpcEdge,
  IpcNode,
  JitterPoint,
  PriorityInheritanceEvent,
  ProcessInfo,
  SnapshotMessage,
  ThreadInfo
} from "@qnx-lens/shared";

export interface GraphAnalysisResult {
  nodes: IpcNode[];
  edges: IpcEdge[];
  deadlocks: DeadlockCycle[];
  piEvents: PriorityInheritanceEvent[];
  anomalies: AnomalyItem[];
}

export interface PreviousFrameContext {
  snapshot: SnapshotMessage;
  sutimeByPid: Map<number, number>;
  apsBankruptciesById: Map<number, number>;
}

const MAX_JITTER_HISTORY = 120;

/**
 * Runs Tarjan's Strongly Connected Components algorithm on a directed wait-for
 * graph (adjacency map: pid -> Set<targetPid>) and returns all SCCs that
 * represent actual cycles (size >= 2, or a self-loop).
 */
export function findDeadlockSccs(adjacency: Map<number, Set<number>>): number[][] {
  let index = 0;
  const indices = new Map<number, number>();
  const lowlink = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const cycles: number[][] = [];

  const allNodes = new Set<number>();
  for (const [u, neighbors] of adjacency.entries()) {
    allNodes.add(u);
    for (const v of neighbors) {
      allNodes.add(v);
    }
  }
  const sortedNodes = Array.from(allNodes).sort((a, b) => a - b);

  const strongConnect = (v: number) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = Array.from(adjacency.get(v) ?? []).sort((a, b) => a - b);
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: number[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }

      if (scc.length >= 2) {
        cycles.push(scc.sort((a, b) => a - b));
      } else if (scc.length === 1) {
        const only = scc[0]!;
        if (adjacency.get(only)?.has(only)) {
          cycles.push([only]);
        }
      }
    }
  };

  for (const node of sortedNodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return cycles;
}

function sumProcessSutime(proc: ProcessInfo): number {
  let total = 0;
  for (const t of proc.threads) {
    total += t.sutime_ns;
  }
  return total;
}

function computeProcessCpuMap(
  snapshot: SnapshotMessage,
  prev?: PreviousFrameContext
): Map<number, number> {
  const cpuMap = new Map<number, number>();
  const dtNs = prev ? snapshot.ts_ns - prev.snapshot.ts_ns : 0;
  const totalCapacityNs = dtNs > 0 ? dtNs * Math.max(1, snapshot.host.cpus) : 0;

  if (prev && totalCapacityNs > 0) {
    for (const proc of snapshot.processes) {
      const curSu = sumProcessSutime(proc);
      const prevSu = prev.sutimeByPid.get(proc.pid);
      if (prevSu !== undefined && curSu >= prevSu) {
        const pct = ((curSu - prevSu) / totalCapacityNs) * 100;
        cpuMap.set(proc.pid, Math.min(100, Math.round(pct * 10) / 10));
      } else {
        cpuMap.set(proc.pid, 0);
      }
    }
    return cpuMap;
  }

  // First-frame heuristic based on APS partition usage and active thread count
  const apsById = new Map(snapshot.aps.map((p) => [p.id, p]));
  const procsByPart = new Map<number, ProcessInfo[]>();
  for (const proc of snapshot.processes) {
    if (proc.aps_partition_id !== undefined) {
      const list = procsByPart.get(proc.aps_partition_id) ?? [];
      list.push(proc);
      procsByPart.set(proc.aps_partition_id, list);
    }
  }

  for (const proc of snapshot.processes) {
    const runningCount = proc.threads.filter((t) => t.state === "RUNNING").length;
    if (proc.aps_partition_id !== undefined && apsById.has(proc.aps_partition_id)) {
      const part = apsById.get(proc.aps_partition_id)!;
      const peers = procsByPart.get(proc.aps_partition_id) ?? [proc];
      const share = part.usage_pct / Math.max(1, peers.length);
      cpuMap.set(proc.pid, Math.round(share * 10) / 10);
    } else {
      cpuMap.set(proc.pid, runningCount > 0 ? Math.min(100, runningCount * 8.5) : 0.5);
    }
  }
  return cpuMap;
}

/**
 * Pure analysis function converting a QNX-Lens SnapshotMessage into:
 * - IPC Wait-For DAG (`nodes`, `edges`)
 * - Tarjan deadlock cycles (`deadlocks`)
 * - Active Priority Inheritance events (`piEvents`)
 * - Detected microkernel anomalies (`anomalies`)
 */
export function analyzeSnapshot(
  snapshot: SnapshotMessage,
  prev?: PreviousFrameContext
): GraphAnalysisResult {
  const procByPid = new Map<number, ProcessInfo>();
  for (const proc of snapshot.processes) {
    procByPid.set(proc.pid, proc);
  }

  const cpuMap = computeProcessCpuMap(snapshot, prev);

  // 1. Collect server effective/base priority metadata per process
  const procPrioMeta = new Map<number, { maxEff: number; maxBase: number; piActive: boolean }>();
  for (const proc of snapshot.processes) {
    let maxEff = 0;
    let maxBase = 0;
    let piActive = false;
    for (const t of proc.threads) {
      if (t.priority > maxEff) maxEff = t.priority;
      if (t.real_priority > maxBase) maxBase = t.real_priority;
      if (t.priority > t.real_priority) piActive = true;
    }
    procPrioMeta.set(proc.pid, { maxEff, maxBase, piActive });
  }

  // 2. Build raw IPC Wait-For edges from SEND / REPLY threads with blocked.kind === "connect"
  const edges: IpcEdge[] = [];
  const adjacency = new Map<number, Set<number>>();

  for (const proc of snapshot.processes) {
    for (const thread of proc.threads) {
      if (
        (thread.state === "SEND" || thread.state === "REPLY") &&
        thread.blocked.kind === "connect" &&
        thread.blocked.pid !== undefined
      ) {
        const targetPid = thread.blocked.pid;
        const targetProc = procByPid.get(targetPid);
        const targetMeta = procPrioMeta.get(targetPid) ?? { maxEff: 0, maxBase: 0, piActive: false };
        const chid = thread.blocked.chid ?? 1;

        const edge: IpcEdge = {
          id: `${proc.pid}:${thread.tid}->${targetPid}:ch${chid}:${thread.state}`,
          fromPid: proc.pid,
          fromTid: thread.tid,
          fromName: proc.name,
          toPid: targetPid,
          toName: targetProc?.name ?? `pid:${targetPid}`,
          state: thread.state,
          chid,
          coid: thread.blocked.coid,
          clientPrio: thread.priority,
          serverEffectivePrio: targetMeta.maxEff,
          serverBasePrio: targetMeta.maxBase,
          priorityInherited: targetMeta.piActive && targetMeta.maxEff >= thread.priority,
          inDeadlock: false
        };
        edges.push(edge);

        let set = adjacency.get(proc.pid);
        if (!set) {
          set = new Set<number>();
          adjacency.set(proc.pid, set);
        }
        set.add(targetPid);
      }
    }
  }

  // 3. Run Tarjan SCC deadlock cycle detection
  const sccs = findDeadlockSccs(adjacency);
  const deadlockPidSet = new Set<number>();
  const deadlocks: DeadlockCycle[] = [];

  for (const sccPids of sccs) {
    const pidSet = new Set(sccPids);
    for (const p of sccPids) deadlockPidSet.add(p);

    const cycleEdgesRaw = edges.filter((e) => pidSet.has(e.fromPid) && pidSet.has(e.toPid));
    const seenEdgeKey = new Set<string>();
    const cycleEdges: DeadlockCycle["edges"] = [];

    for (const e of cycleEdgesRaw) {
      e.inDeadlock = true;
      const key = `${e.fromPid}->${e.toPid}:${e.state}:${e.chid}`;
      if (!seenEdgeKey.has(key)) {
        seenEdgeKey.add(key);
        cycleEdges.push({
          from: e.fromName,
          to: e.toName,
          state: e.state,
          chid: e.chid
        });
      }
    }

    deadlocks.push({
      pids: sccPids,
      names: sccPids.map((pid) => procByPid.get(pid)?.name ?? `pid:${pid}`),
      edges: cycleEdges
    });
  }

  // 4. Build IpcNode list
  const nodes: IpcNode[] = snapshot.processes.map((proc) => {
    const meta = procPrioMeta.get(proc.pid) ?? { maxEff: 0, maxBase: 0, piActive: false };
    return {
      pid: proc.pid,
      name: proc.name,
      role: proc.role,
      resmgrPath: proc.resmgr_path,
      threadCount: proc.threads.length,
      maxEffectivePrio: meta.maxEff,
      maxBasePrio: meta.maxBase,
      piActive: meta.piActive,
      inDeadlock: deadlockPidSet.has(proc.pid),
      cpuPct: cpuMap.get(proc.pid) ?? 0,
      apsPartitionId: proc.aps_partition_id
    };
  });

  // 5. Extract Priority Inheritance events (priority > real_priority)
  const piEvents: PriorityInheritanceEvent[] = [];
  for (const proc of snapshot.processes) {
    const incomingEdges = edges
      .filter((e) => e.toPid === proc.pid)
      .sort((a, b) => {
        if (a.state !== b.state) return a.state === "REPLY" ? -1 : 1;
        return b.clientPrio - a.clientPrio;
      });
    const topCaller = incomingEdges[0];

    for (const t of proc.threads) {
      if (t.priority > t.real_priority) {
        piEvents.push({
          pid: proc.pid,
          tid: t.tid,
          processName: proc.name,
          basePrio: t.real_priority,
          effectivePrio: t.priority,
          boostDelta: t.priority - t.real_priority,
          causedByPid: topCaller?.fromPid,
          causedByName: topCaller?.fromName
        });
      }
    }
  }

  // 6. Detect microkernel anomalies
  const anomalies = detectAnomalies(snapshot, nodes, edges, deadlocks, prev);

  return {
    nodes,
    edges,
    deadlocks,
    piEvents,
    anomalies
  };
}

function detectAnomalies(
  snapshot: SnapshotMessage,
  _nodes: IpcNode[],
  edges: IpcEdge[],
  deadlocks: DeadlockCycle[],
  prev?: PreviousFrameContext
): AnomalyItem[] {
  const anomalies: AnomalyItem[] = [];
  const procByPid = new Map(snapshot.processes.map((p) => [p.pid, p]));

  // (A) IPC_DEADLOCK
  for (let i = 0; i < deadlocks.length; i += 1) {
    const cycle = deadlocks[i]!;
    const cyclePidSet = new Set(cycle.pids);

    // Also identify upstream safety/client processes starved by this deadlock cycle
    const starvedClients = edges.filter(
      (e) => !cyclePidSet.has(e.fromPid) && cyclePidSet.has(e.toPid)
    );
    const involvedPids = Array.from(
      new Set([...cycle.pids, ...starvedClients.map((e) => e.fromPid)])
    );
    const involvedNames = involvedPids.map((pid) => procByPid.get(pid)?.name ?? `pid:${pid}`);

    const cycleStr = [...cycle.names, cycle.names[0]].join(" -> ");
    const starvedStr =
      starvedClients.length > 0
        ? `; starving upstream client(s): ${Array.from(new Set(starvedClients.map((e) => e.fromName))).join(", ")}`
        : "";

    anomalies.push({
      id: `ipc_deadlock_${cycle.pids.join("_")}`,
      kind: "IPC_DEADLOCK",
      severity: "critical",
      title: `Circular IPC Deadlock (${cycle.names.join(" <-> ")})`,
      summary: `Wait-For cycle detected: ${cycleStr}${starvedStr}. Synchronous MsgSend/MsgReply circular dependency permanently halts involved threads.`,
      involvedPids,
      involvedNames,
      evidence: {
        cyclePids: cycle.pids,
        cycleNames: cycle.names,
        edges: cycle.edges,
        starvedClients: starvedClients.map((e) => ({
          pid: e.fromPid,
          name: e.fromName,
          state: e.state,
          prio: e.clientPrio
        })),
        brakeLastLatencyUs: snapshot.rig_metrics.brake_last_latency_us
      }
    });
  }

  // (B) PRIORITY_INVERSION (unmitigated non-PI mutex held by low-prio thread)
  const allThreads: Array<{ proc: ProcessInfo; thread: ThreadInfo }> = [];
  for (const proc of snapshot.processes) {
    for (const thread of proc.threads) {
      allThreads.push({ proc, thread });
    }
  }

  const piInversionFoundPids = new Set<number>();
  for (const { proc, thread: waiter } of allThreads) {
    if (waiter.state !== "MUTEX" || waiter.blocked.kind !== "sync") continue;

    const holderPid = waiter.blocked.pid ?? proc.pid;
    const holderProc = procByPid.get(holderPid);
    if (!holderProc) continue;

    const holder =
      waiter.blocked.tid !== undefined
        ? holderProc.threads.find((t) => t.tid === waiter.blocked.tid)
        : holderProc.threads.find((t) => t.tid !== waiter.tid && t.priority < waiter.priority);

    if (!holder) continue;

    // Unmitigated priority inversion: waiter has much higher effective priority than holder,
    // proving PTHREAD_PRIO_INHERIT did NOT boost the mutex owner!
    if (waiter.priority >= 30 && holder.priority < waiter.priority && waiter.priority - holder.priority >= 15) {
      const preemptors = allThreads.filter(
        ({ thread: mid }) =>
          mid.state === "RUNNING" &&
          mid.priority > holder.priority &&
          mid.priority < waiter.priority
      );

      // Upstream IPC clients waiting on the blocked mutex waiter's process
      const upstreamClients = edges.filter((e) => e.toPid === proc.pid && e.clientPrio >= 30);

      const involvedPids = Array.from(
        new Set([
          ...upstreamClients.map((e) => e.fromPid),
          proc.pid,
          holderProc.pid,
          ...preemptors.map((p) => p.proc.pid)
        ])
      );
      const involvedNames = involvedPids.map((pid) => procByPid.get(pid)?.name ?? `pid:${pid}`);
      piInversionFoundPids.add(proc.pid);

      const preemptorDesc =
        preemptors.length > 0
          ? ` Medium-priority ${preemptors[0]!.proc.name} (prio ${preemptors[0]!.thread.priority}) is actively preempting lock holder.`
          : "";

      anomalies.push({
        id: `prio_inversion_${proc.pid}_${waiter.tid}_${holder.tid}`,
        kind: "PRIORITY_INVERSION",
        severity: "critical",
        title: `Unmitigated Priority Inversion on ${proc.name} (${waiter.blocked.sync_id ?? "mutex"})`,
        summary: `${proc.name}:${waiter.name ?? `tid${waiter.tid}`} (eff prio ${waiter.priority}) is MUTEX-blocked on ${holderProc.name}:${holder.name ?? `tid${holder.tid}`} stuck at prio ${holder.priority} (${holder.state}) without PTHREAD_PRIO_INHERIT.${preemptorDesc}`,
        involvedPids,
        involvedNames,
        evidence: {
          waiter: {
            pid: proc.pid,
            tid: waiter.tid,
            name: waiter.name,
            effectivePrio: waiter.priority,
            basePrio: waiter.real_priority
          },
          holder: {
            pid: holderProc.pid,
            tid: holder.tid,
            name: holder.name,
            effectivePrio: holder.priority,
            basePrio: holder.real_priority,
            state: holder.state
          },
          syncId: waiter.blocked.sync_id ?? "unknown_mutex",
          preemptors: preemptors.map((p) => ({
            pid: p.proc.pid,
            name: p.proc.name,
            tid: p.thread.tid,
            priority: p.thread.priority
          })),
          upstreamClients: upstreamClients.map((e) => ({
            pid: e.fromPid,
            name: e.fromName,
            priority: e.clientPrio
          }))
        }
      });
    }
  }

  // (C) RESMGR_STALL (slow MsgReply blocking high-priority client without deadlock/mutex inversion)
  const deadlockPidSet = new Set(deadlocks.flatMap((d) => d.pids));
  const resmgrReplyEdges = edges.filter((e) => {
    const srv = procByPid.get(e.toPid);
    return (
      e.state === "REPLY" &&
      e.clientPrio >= 40 &&
      srv !== undefined &&
      (srv.role === "resmgr" || srv.resmgr_path !== undefined) &&
      !deadlockPidSet.has(e.toPid) &&
      !piInversionFoundPids.has(e.toPid)
    );
  });

  for (const edge of resmgrReplyEdges) {
    const srv = procByPid.get(edge.toPid)!;
    const stalledWorker = srv.threads.find(
      (t) => (t.state === "NANOSLEEP" || t.state === "STOPPED") && t.priority >= 40
    );
    const highLatency = snapshot.rig_metrics.brake_last_latency_us >= 25_000;
    const explicitStall = snapshot.rig_metrics.active_fault === "stall_reply";

    if (stalledWorker || highLatency || explicitStall) {
      const queuedSenders = edges.filter((e) => e.toPid === srv.pid && e.state === "SEND");
      const involvedPids = Array.from(
        new Set([edge.fromPid, srv.pid, ...queuedSenders.map((q) => q.fromPid)])
      );
      const involvedNames = involvedPids.map((pid) => procByPid.get(pid)?.name ?? `pid:${pid}`);

      anomalies.push({
        id: `resmgr_stall_${srv.pid}_${edge.fromPid}`,
        kind: "RESMGR_STALL",
        severity: snapshot.rig_metrics.brake_last_latency_us >= 50_000 ? "critical" : "warning",
        title: `Resource Manager Reply Stall on ${srv.resmgr_path ?? srv.name}`,
        summary: `${edge.fromName} (prio ${edge.clientPrio}) is REPLY-blocked on ${srv.name} (chid ${edge.chid}); worker ${stalledWorker?.name ?? "resmgr_worker"} is ${stalledWorker?.state ?? "delayed"} causing ${(snapshot.rig_metrics.brake_last_latency_us / 1000).toFixed(1)} ms latency.`,
        involvedPids,
        involvedNames,
        evidence: {
          serverPid: srv.pid,
          serverName: srv.name,
          resmgrPath: srv.resmgr_path,
          workerTid: stalledWorker?.tid,
          workerState: stalledWorker?.state ?? "DELAYED",
          clientPid: edge.fromPid,
          clientName: edge.fromName,
          clientPrio: edge.clientPrio,
          queuedSenders: queuedSenders.map((q) => q.fromName),
          brakeLastLatencyUs: snapshot.rig_metrics.brake_last_latency_us
        }
      });
    }
  }

  // (D) APS_SATURATION (active budget cap hit or new bankruptcy)
  if (snapshot.host.aps_enabled) {
    const safetyPart = snapshot.aps.find((p) => p.name.toLowerCase().includes("safety"));
    for (const part of snapshot.aps) {
      const prevBankruptcies = prev?.apsBankruptciesById.get(part.id);
      const newBankruptcy = prevBankruptcies !== undefined && part.bankruptcies > prevBankruptcies;
      const nearCap = part.budget_pct > 0 && part.usage_pct >= part.budget_pct * 0.92;

      if (nearCap || newBankruptcy) {
        const partProcs = snapshot.processes.filter((p) => p.aps_partition_id === part.id);
        const safetyProtected =
          safetyPart !== undefined &&
          snapshot.rig_metrics.brake_last_latency_us < 20_000 &&
          snapshot.rig_metrics.brake_loop_hz >= 45;

        anomalies.push({
          id: `aps_saturation_${part.id}`,
          kind: "APS_SATURATION",
          severity: "warning",
          title: `APS Partition '${part.name}' Saturated (${part.usage_pct.toFixed(1)}% / ${part.budget_pct}%)`,
          summary: `Adaptive Partition '${part.name}' hit ${part.usage_pct.toFixed(1)}% of its ${part.budget_pct}% CPU budget (bankruptcies: ${part.bankruptcies}).${safetyProtected ? ` SafetyBrake partition remains protected (${snapshot.rig_metrics.brake_loop_hz} Hz, ${snapshot.rig_metrics.brake_last_latency_us} us).` : ""}`,
          involvedPids: partProcs.map((p) => p.pid),
          involvedNames: partProcs.map((p) => p.name),
          evidence: {
            partitionId: part.id,
            partitionName: part.name,
            budgetPct: part.budget_pct,
            usagePct: part.usage_pct,
            bankruptcies: part.bankruptcies,
            safetyProtected,
            brakeLoopHz: snapshot.rig_metrics.brake_loop_hz,
            brakeLastLatencyUs: snapshot.rig_metrics.brake_last_latency_us
          }
        });
      }
    }
  }

  // (E) DEADLINE_MISS (active 50Hz / 20ms safety brake deadline violation)
  const prevMisses = prev?.snapshot.rig_metrics.deadline_misses;
  const activeNewMisses =
    prevMisses !== undefined &&
    snapshot.rig_metrics.deadline_misses > prevMisses &&
    (snapshot.rig_metrics.brake_last_latency_us > 5_000 || snapshot.rig_metrics.brake_loop_hz < 45);
  const exceeding20ms =
    snapshot.rig_metrics.brake_last_latency_us > 20_000 ||
    snapshot.rig_metrics.brake_p99_us > 20_000;

  if (exceeding20ms || activeNewMisses) {
    const brakeProc = snapshot.processes.find((p) => p.role === "safety" || p.name === "brake_ctrl");
    anomalies.push({
      id: "deadline_miss_brake_50hz",
      kind: "DEADLINE_MISS",
      severity: snapshot.rig_metrics.brake_last_latency_us > 20_000 ? "critical" : "warning",
      title: `50Hz Safety Brake Deadline Miss (${(snapshot.rig_metrics.brake_last_latency_us / 1000).toFixed(1)} ms > 20.0 ms)`,
      summary: `brake_ctrl loop dropped to ${snapshot.rig_metrics.brake_loop_hz} Hz (last: ${snapshot.rig_metrics.brake_last_latency_us} us, p99: ${snapshot.rig_metrics.brake_p99_us} us, total misses: ${snapshot.rig_metrics.deadline_misses}).`,
      involvedPids: brakeProc ? [brakeProc.pid] : [],
      involvedNames: brakeProc ? [brakeProc.name] : ["brake_ctrl"],
      evidence: {
        brakeLoopHz: snapshot.rig_metrics.brake_loop_hz,
        brakeLastLatencyUs: snapshot.rig_metrics.brake_last_latency_us,
        brakeP99Us: snapshot.rig_metrics.brake_p99_us,
        deadlineMisses: snapshot.rig_metrics.deadline_misses,
        budgetPeriodUs: 20_000
      }
    });
  }

  return anomalies;
}

/**
 * Stateful telemetry analyzer keeping previous-frame CPU deltas and rolling
 * 120-point brake jitter history.
 */
export class TelemetryAnalyzer {
  private prevCtx: PreviousFrameContext | undefined;
  private jitterHistory: JitterPoint[] = [];

  public reset(): void {
    this.prevCtx = undefined;
    this.jitterHistory = [];
  }

  public getJitterHistory(): JitterPoint[] {
    return this.jitterHistory.slice();
  }

  public ingest(snapshot: SnapshotMessage): GraphAnalysisResult & { jitterHistory: JitterPoint[] } {
    const result = analyzeSnapshot(snapshot, this.prevCtx);

    const point: JitterPoint = {
      seq: snapshot.seq,
      tsMs: Math.round(snapshot.ts_ns / 1_000_000),
      lastUs: snapshot.rig_metrics.brake_last_latency_us,
      p99Us: snapshot.rig_metrics.brake_p99_us,
      fault: snapshot.rig_metrics.active_fault
    };
    this.jitterHistory.push(point);
    if (this.jitterHistory.length > MAX_JITTER_HISTORY) {
      this.jitterHistory.shift();
    }

    const sutimeByPid = new Map<number, number>();
    for (const proc of snapshot.processes) {
      sutimeByPid.set(proc.pid, sumProcessSutime(proc));
    }
    const apsBankruptciesById = new Map<number, number>();
    for (const part of snapshot.aps) {
      apsBankruptciesById.set(part.id, part.bankruptcies);
    }

    this.prevCtx = {
      snapshot,
      sutimeByPid,
      apsBankruptciesById
    };

    return {
      ...result,
      jitterHistory: this.getJitterHistory()
    };
  }
}

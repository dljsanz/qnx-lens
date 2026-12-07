import {
  PerfettoTraceDocument,
  PerfettoTraceEvent,
  ProcessInfo,
  SnapshotMessage,
  ThreadInfo,
  TraceSummaryMessage
} from "@qnx-lens/shared";
import { TelemetryAnalyzer } from "./graphEngine.js";

interface ActiveSpan {
  pid: number;
  tid: number;
  signature: string;
  startUs: number;
  endUs: number;
  thread: ThreadInfo;
}

function medianPositiveDeltaUs(snapshots: SnapshotMessage[]): number {
  if (snapshots.length < 2) return 250_000;
  const deltas: number[] = [];
  for (let i = 0; i + 1 < snapshots.length; i += 1) {
    const d = Math.round((snapshots[i + 1]!.ts_ns - snapshots[i]!.ts_ns) / 1000);
    if (d > 0) deltas.push(d);
  }
  if (deltas.length === 0) return 250_000;
  deltas.sort((a, b) => a - b);
  return Math.max(1000, deltas[Math.floor(deltas.length / 2)]!);
}

function threadSignature(t: ThreadInfo): string {
  return [
    t.state,
    t.policy,
    t.priority,
    t.real_priority,
    t.blocked.kind,
    t.blocked.pid ?? "",
    t.blocked.chid ?? "",
    t.blocked.sync_id ?? ""
  ].join("|");
}

function pickReceiverTid(targetProc: ProcessInfo | undefined, chid: number): number {
  if (!targetProc || targetProc.threads.length === 0) return 1;
  const rxOnChid = targetProc.threads.find(
    (t) => t.state === "RECEIVE" && t.blocked.kind === "channel" && t.blocked.chid === chid
  );
  if (rxOnChid) return rxOnChid.tid;
  const anyRx = targetProc.threads.find((t) => t.state === "RECEIVE");
  if (anyRx) return anyRx.tid;
  const tid1 = targetProc.threads.find((t) => t.tid === 1);
  return tid1 ? tid1.tid : targetProc.threads[0]!.tid;
}

/**
 * Exports a sequence of QNX-Lens SnapshotMessage frames (and optional TraceSummaryMessages)
 * into a Chrome Trace Event / Perfetto JSON document directly openable at https://ui.perfetto.dev.
 */
export function exportToPerfettoTrace(
  snapshots: SnapshotMessage[],
  traces: TraceSummaryMessage[] = []
): PerfettoTraceDocument {
  const generatedAt = new Date().toISOString();

  if (snapshots.length === 0) {
    return {
      traceEvents: [],
      displayTimeUnit: "ms",
      otherData: {
        generator: "QNX-Lens Perfetto Exporter",
        version: "1.0.0",
        frameCount: 0,
        traceBurstCount: traces.length,
        generatedAt
      }
    };
  }

  // Ensure monotonic chronological ordering without mutating caller array
  const ordered = snapshots.slice().sort((a, b) => a.ts_ns - b.ts_ns);
  const firstSnap = ordered[0]!;
  const t0Ns = firstSnap.ts_ns;
  const defaultDurUs = medianPositiveDeltaUs(ordered);

  const traceEvents: PerfettoTraceEvent[] = [];

  // 1. Metadata events (ph: "M") for process_name and thread_name
  const seenProcs = new Set<number>();
  const seenThreads = new Set<string>();

  for (const snap of ordered) {
    for (const proc of snap.processes) {
      if (!seenProcs.has(proc.pid)) {
        seenProcs.add(proc.pid);
        traceEvents.push({
          name: "process_name",
          ph: "M",
          pid: proc.pid,
          args: {
            name: proc.resmgr_path ? `${proc.name} (${proc.resmgr_path})` : proc.name,
            role: proc.role
          }
        });
      }
      for (const thread of proc.threads) {
        const tKey = `${proc.pid}:${thread.tid}`;
        if (!seenThreads.has(tKey)) {
          seenThreads.add(tKey);
          traceEvents.push({
            name: "thread_name",
            ph: "M",
            pid: proc.pid,
            tid: thread.tid,
            args: {
              name: thread.name ?? `tid_${thread.tid}`
            }
          });
        }
      }
    }
  }

  // 2. Contiguous thread duration slices (ph: "X"), IPC flows (ph: "s"/"f"),
  //    counters (ph: "C"), and anomaly markers (ph: "i")
  const activeSpans = new Map<string, ActiveSpan>();
  const analyzer = new TelemetryAnalyzer();
  let flowSeq = 1;
  let lastAnomalyFingerprint = "";
  let maxEndUs = defaultDurUs;

  const flushSpan = (span: ActiveSpan) => {
    const t = span.thread;
    const dur = Math.max(1, span.endUs - span.startUs);
    traceEvents.push({
      name: `STATE_${t.state}`,
      cat: "qnx.thread",
      ph: "X",
      ts: span.startUs,
      dur,
      pid: span.pid,
      tid: span.tid,
      args: {
        state: t.state,
        policy: t.policy,
        priority: t.priority,
        real_priority: t.real_priority,
        pi_boost: Math.max(0, t.priority - t.real_priority),
        last_cpu: t.last_cpu,
        blocked_kind: t.blocked.kind,
        ...(t.blocked.pid !== undefined ? { blocked_pid: t.blocked.pid } : {}),
        ...(t.blocked.chid !== undefined ? { blocked_chid: t.blocked.chid } : {}),
        ...(t.blocked.coid !== undefined ? { coid: t.blocked.coid } : {}),
        ...(t.blocked.sync_id !== undefined ? { sync_id: t.blocked.sync_id } : {})
      }
    });
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const snap = ordered[i]!;
    const frameStartUs = Math.max(0, Math.round((snap.ts_ns - t0Ns) / 1000));
    const nextStartUs =
      i + 1 < ordered.length
        ? Math.max(frameStartUs + 1000, Math.round((ordered[i + 1]!.ts_ns - t0Ns) / 1000))
        : frameStartUs + defaultDurUs;
    if (nextStartUs > maxEndUs) maxEndUs = nextStartUs;

    const procByPid = new Map<number, ProcessInfo>();
    for (const p of snap.processes) procByPid.set(p.pid, p);

    const presentKeys = new Set<string>();

    for (const proc of snap.processes) {
      for (const thread of proc.threads) {
        const key = `${proc.pid}:${thread.tid}`;
        presentKeys.add(key);
        const sig = threadSignature(thread);
        const existing = activeSpans.get(key);

        if (existing && existing.signature === sig) {
          existing.endUs = nextStartUs;
        } else {
          if (existing) flushSpan(existing);
          activeSpans.set(key, {
            pid: proc.pid,
            tid: thread.tid,
            signature: sig,
            startUs: frameStartUs,
            endUs: nextStartUs,
            thread
          });
        }

        // IPC Flow events (ph: "s" -> ph: "f") when blocked in SEND or REPLY
        if (
          (thread.state === "SEND" || thread.state === "REPLY") &&
          thread.blocked.kind === "connect" &&
          thread.blocked.pid !== undefined
        ) {
          const toPid = thread.blocked.pid;
          const chid = thread.blocked.chid ?? 1;
          const receiverTid = pickReceiverTid(procByPid.get(toPid), chid);
          const flowId = `ipc_${flowSeq++}`;
          const endFlowTs =
            frameStartUs + Math.max(1, Math.min(500, Math.floor((nextStartUs - frameStartUs) / 4)));

          traceEvents.push({
            name: `IPC_${thread.state}_ch${chid}`,
            cat: "qnx.ipc",
            ph: "s",
            ts: frameStartUs,
            pid: proc.pid,
            tid: thread.tid,
            id: flowId,
            args: {
              from_pid: proc.pid,
              from_tid: thread.tid,
              to_pid: toPid,
              chid,
              coid: thread.blocked.coid,
              state: thread.state,
              client_prio: thread.priority
            }
          });
          traceEvents.push({
            name: `IPC_${thread.state}_ch${chid}`,
            cat: "qnx.ipc",
            ph: "f",
            bp: "e",
            ts: endFlowTs,
            pid: toPid,
            tid: receiverTid,
            id: flowId,
            args: {
              from_pid: proc.pid,
              to_pid: toPid,
              chid,
              state: thread.state
            }
          });
        }

        // Priority Inheritance counter when effective priority > base real_priority
        if (thread.priority > thread.real_priority) {
          traceEvents.push({
            name: "thread_priority",
            cat: "qnx.metrics",
            ph: "C",
            ts: frameStartUs,
            pid: proc.pid,
            args: {
              [`${proc.name}:tid${thread.tid}_eff`]: thread.priority,
              [`${proc.name}:tid${thread.tid}_base`]: thread.real_priority
            }
          });
        }
      }
    }

    // Close spans for threads no longer present in this snapshot
    for (const [key, span] of activeSpans.entries()) {
      if (!presentKeys.has(key)) {
        flushSpan(span);
        activeSpans.delete(key);
      }
    }

    // Brake latency counter
    const brakeProc = snap.processes.find((p) => p.role === "safety" || p.name === "brake_ctrl");
    traceEvents.push({
      name: "brake_latency_us",
      cat: "qnx.metrics",
      ph: "C",
      ts: frameStartUs,
      pid: brakeProc?.pid ?? 0,
      args: {
        last_us: snap.rig_metrics.brake_last_latency_us,
        p99_us: snap.rig_metrics.brake_p99_us
      }
    });

    // APS partition usage counters
    for (const part of snap.aps) {
      traceEvents.push({
        name: `aps_${part.name}_pct`,
        cat: "qnx.metrics",
        ph: "C",
        ts: frameStartUs,
        pid: 0,
        args: {
          usage_pct: part.usage_pct,
          budget_pct: part.budget_pct
        }
      });
    }

    // Anomaly / deadlock instant markers (ph: "i", s: "g")
    const analysis = analyzer.ingest(snap);
    const anomalyFp = analysis.anomalies.map((a) => `${a.kind}:${a.id}`).sort().join("|");
    if (analysis.anomalies.length > 0 && anomalyFp !== lastAnomalyFingerprint) {
      for (const anom of analysis.anomalies) {
        traceEvents.push({
          name: `${anom.kind}: ${anom.title}`,
          cat: "qnx.anomaly",
          ph: "i",
          s: "g",
          ts: frameStartUs,
          pid: anom.involvedPids[0] ?? 0,
          args: {
            kind: anom.kind,
            severity: anom.severity,
            summary: anom.summary,
            involved_pids: anom.involvedPids,
            involved_names: anom.involvedNames,
            seq: snap.seq
          }
        });
      }
    }
    lastAnomalyFingerprint = anomalyFp;
  }

  // Flush remaining active spans
  for (const span of activeSpans.values()) {
    flushSpan(span);
  }
  activeSpans.clear();

  // 3. Instant markers for attached tracelogger TraceSummaryMessages
  for (const trace of traces) {
    const rawTsUs = Math.round((trace.ts_ns - t0Ns) / 1000);
    const clampedTsUs = Math.max(0, Math.min(maxEndUs, rawTsUs));
    traceEvents.push({
      name: `TRACE_BURST (${trace.duration_ms}ms, p99=${trace.ipc_latency_us.p99.toFixed(1)}us)`,
      cat: "qnx.anomaly",
      ph: "i",
      s: "g",
      ts: clampedTsUs,
      pid: 0,
      args: {
        trace_id: trace.id,
        duration_ms: trace.duration_ms,
        total_events: trace.total_events,
        context_switches: trace.context_switches,
        ipc_calls: trace.ipc_calls,
        ipc_latency_us: trace.ipc_latency_us,
        top_talkers: trace.top_talkers
      }
    });
  }

  return {
    traceEvents,
    displayTimeUnit: "ms",
    otherData: {
      generator: "QNX-Lens Perfetto Exporter",
      version: "1.0.0",
      arch: firstSnap.host.arch,
      qnx_ver: firstSnap.host.qnx_ver,
      kernel: firstSnap.host.kernel,
      source_mode: firstSnap.host.source_mode,
      frameCount: ordered.length,
      traceBurstCount: traces.length,
      generatedAt
    }
  };
}

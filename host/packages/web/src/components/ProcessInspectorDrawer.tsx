import { useEffect, useMemo } from "react";
import type {
  BlockedTarget,
  EnrichedTelemetry,
  ProcessConnectionItem,
  ThreadInfo,
  ThreadState
} from "@qnx-lens/shared";
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  GitBranch,
  Link2,
  Loader2,
  Radio,
  Sparkles,
  X,
  Zap
} from "lucide-react";

interface ProcessInspectorDrawerProps {
  pid: number | null;
  telemetry: EnrichedTelemetry | null;
  isPaused: boolean;
  busyAction: string | null;
  diagnosing: boolean;
  onClose: () => void;
  onSelectPid: (pid: number) => void;
  onCaptureTrace: () => Promise<void>;
  onDiagnose: (question?: string) => Promise<unknown>;
}

function stateTone(state: ThreadState): string {
  switch (state) {
    case "RUNNING":
      return "emerald";
    case "REPLY":
      return "cyan";
    case "SEND":
    case "NET_SEND":
    case "NET_REPLY":
      return "blue";
    case "MUTEX":
    case "CONDVAR":
    case "SEM":
      return "amber";
    case "DEAD":
    case "STOPPED":
      return "crimson";
    case "READY":
      return "violet";
    default:
      return "slate";
  }
}

function formatCpuTime(ns: number): string {
  if (!Number.isFinite(ns) || ns <= 0) return "0.0 ms";
  const ms = ns / 1_000_000;
  if (ms < 1) return `${Math.round(ns / 1000)} μs`;
  if (ms < 1000) return `${ms.toFixed(1)} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(2)} s`;
  const mins = Math.floor(sec / 60);
  const rem = (sec % 60).toFixed(1);
  return `${mins}m ${rem}s`;
}

function formatHexFlags(flags: number): string {
  return `0x${(flags >>> 0).toString(16).padStart(4, "0")}`;
}

function formatPolicy(policy: ThreadInfo["policy"]): string {
  return policy === "UNKNOWN" ? "—" : policy;
}

function formatCpu(lastCpu: number): { text: string; title: string } {
  // QNX reports 0xFFFF (65535) for threads not yet scheduled on a core.
  if (!Number.isFinite(lastCpu) || lastCpu >= 256) {
    return { text: "—", title: `Unscheduled (raw ${lastCpu})` };
  }
  return { text: `C${lastCpu}`, title: `Last CPU core ${lastCpu}` };
}

interface BlockedSummary {
  label: string;
  tooltip: string;
  peerPid?: number;
  tone?: "cyan" | "amber";
}

function describeBlocked(
  blocked: BlockedTarget,
  pidNameMap: Map<number, string>
): BlockedSummary {
  if (blocked.kind === "none") {
    return { label: "—", tooltip: "Not blocked" };
  }
  if (blocked.kind === "connect") {
    const targetPid = blocked.pid ?? 0;
    const chid = blocked.chid ?? 0;
    const peerName = pidNameMap.get(targetPid);
    const label = `${targetPid}:${chid}${peerName ? ` · ${peerName}` : ""}`;
    const details = [
      `PID ${targetPid}`,
      `chid ${chid}`,
      peerName ?? null,
      blocked.coid !== undefined ? `coid ${blocked.coid}` : null,
      blocked.scoid !== undefined ? `scoid ${blocked.scoid}` : null
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      label,
      tooltip: details,
      peerPid: targetPid > 0 ? targetPid : undefined,
      tone: "cyan"
    };
  }
  if (blocked.kind === "channel") {
    const chid = blocked.chid ?? 0;
    return {
      label: `ch:${chid} · MsgReceivev`,
      tooltip: `Blocked in MsgReceivev() on channel ${chid}`
    };
  }
  if (blocked.kind === "sync") {
    const id = blocked.sync_id ?? "mutex/sync";
    return {
      label: id,
      tooltip: `Blocked on sync object ${id}`,
      tone: "amber"
    };
  }
  if (blocked.kind === "join") {
    const tid = blocked.tid ?? 0;
    return {
      label: `join T${tid}`,
      tooltip: `Waiting in pthread_join() for TID ${tid}`
    };
  }
  return { label: "—", tooltip: "Not blocked" };
}

export function ProcessInspectorDrawer({
  pid,
  telemetry,
  isPaused,
  busyAction,
  diagnosing,
  onClose,
  onSelectPid,
  onCaptureTrace,
  onDiagnose
}: ProcessInspectorDrawerProps) {
  useEffect(() => {
    if (pid === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, pid]);

  const detail = useMemo(() => {
    if (pid === null || !telemetry) return null;
    const procs = telemetry.snapshot.processes;
    const proc = procs.find((p) => p.pid === pid);
    if (!proc) return null;

    const pidNameMap = new Map<number, string>();
    for (const p of procs) pidNameMap.set(p.pid, p.name);

    const node = telemetry.graph.nodes.find((n) => n.pid === pid) ?? null;
    const parentProc = procs.find((p) => p.pid === proc.ppid) ?? null;
    const children = procs
      .filter((p) => p.ppid === proc.pid && p.pid !== proc.pid)
      .sort((a, b) => a.pid - b.pid);

    const apsPart =
      proc.aps_partition_id !== undefined
        ? telemetry.snapshot.aps.find((a) => a.id === proc.aps_partition_id) ??
          null
        : null;

    const connections: ProcessConnectionItem[] = [];
    for (const t of proc.threads) {
      if (t.blocked.kind === "connect" && t.blocked.pid !== undefined) {
        connections.push({
          direction: "outbound",
          tid: t.tid,
          peerPid: t.blocked.pid,
          peerName: pidNameMap.get(t.blocked.pid) ?? `PID ${t.blocked.pid}`,
          chid: t.blocked.chid ?? 0,
          coid: t.blocked.coid,
          scoid: t.blocked.scoid,
          state: t.state === "SEND" ? "SEND" : "REPLY"
        });
      }
    }
    for (const other of procs) {
      if (other.pid === proc.pid) continue;
      for (const t of other.threads) {
        if (t.blocked.kind === "connect" && t.blocked.pid === proc.pid) {
          connections.push({
            direction: "inbound",
            tid: t.tid,
            peerPid: other.pid,
            peerName: other.name,
            chid: t.blocked.chid ?? 0,
            coid: t.blocked.coid,
            scoid: t.blocked.scoid,
            state: t.state === "SEND" ? "SEND" : "REPLY"
          });
        }
      }
    }

    const seenConn = new Set(
      connections.map(
        (c) => `${c.direction}:${c.peerPid}:${c.tid}:${c.chid}:${c.state}`
      )
    );
    for (const e of telemetry.graph.edges) {
      if (e.fromPid === proc.pid) {
        const k = `outbound:${e.toPid}:${e.fromTid}:${e.chid}:${e.state}`;
        if (!seenConn.has(k)) {
          seenConn.add(k);
          connections.push({
            direction: "outbound",
            tid: e.fromTid,
            peerPid: e.toPid,
            peerName: e.toName,
            chid: e.chid,
            coid: e.coid,
            state: e.state
          });
        }
      } else if (e.toPid === proc.pid) {
        const k = `inbound:${e.fromPid}:${e.fromTid}:${e.chid}:${e.state}`;
        if (!seenConn.has(k)) {
          seenConn.add(k);
          connections.push({
            direction: "inbound",
            tid: e.fromTid,
            peerPid: e.fromPid,
            peerName: e.fromName,
            chid: e.chid,
            coid: e.coid,
            state: e.state
          });
        }
      }
    }

    const piEvents = telemetry.piEvents.filter((ev) => ev.pid === proc.pid);
    const anomalies = telemetry.anomalies.filter((a) =>
      a.involvedPids.includes(proc.pid)
    );

    const lowerName = proc.name.toLowerCase();
    const traceTalkers = (telemetry.latestTrace?.top_talkers ?? []).filter(
      (tk) =>
        tk.from.toLowerCase().includes(lowerName) ||
        tk.to.toLowerCase().includes(lowerName) ||
        lowerName.includes(tk.from.toLowerCase()) ||
        lowerName.includes(tk.to.toLowerCase())
    );

    const threadsSorted = [...proc.threads].sort(
      (a, b) =>
        b.priority - b.real_priority - (a.priority - a.real_priority) ||
        b.priority - a.priority ||
        a.tid - b.tid
    );

    return {
      proc,
      node,
      parentProc,
      children,
      apsPart,
      connections,
      piEvents,
      anomalies,
      traceTalkers,
      threadsSorted,
      pidNameMap
    };
  }, [pid, telemetry]);

  if (pid === null) return null;

  const mode = telemetry?.connection.mode ?? "mock";
  const isReplay = mode === "replay";
  const capturingTrace = busyAction === "trace";
  const latestTrace = telemetry?.latestTrace ?? null;

  return (
    <div
      className="drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="inspector-drawer inspector-drawer--wide"
        role="dialog"
        aria-modal="true"
        aria-label="Process Deep-Dive Inspector"
      >
        {!detail ? (
          <div className="inspector-empty">
            <div className="inspector-header">
              <h2 className="inspector-title mono">PID {pid}</h2>
              <button
                type="button"
                className="btn-icon-close"
                onClick={onClose}
                aria-label="Close inspector"
              >
                <X size={16} />
              </button>
            </div>
            <div className="empty-state mono">
              PID {pid} is not present in this frame.
            </div>
          </div>
        ) : (
          <>
            <div className="inspector-header">
              <div className="inspector-title-col">
                <div className="inspector-title-row">
                  <span className={`role-dot role-dot--${detail.proc.role}`} />
                  <h2 className="inspector-title">{detail.proc.name}</h2>
                  <span className="pill pill--muted mono">
                    PID {detail.proc.pid}
                  </span>
                  <span className="pill pill--muted mono">
                    {detail.proc.role}
                  </span>
                  {isPaused && (
                    <span className="pill pill--amber mono">Scrubbed</span>
                  )}
                </div>

                <div className="inspector-meta-strip mono">
                  {detail.parentProc ? (
                    <button
                      type="button"
                      className="meta-link"
                      onClick={() => onSelectPid(detail.parentProc!.pid)}
                      title="Inspect parent process"
                    >
                      PPID {detail.proc.ppid} · {detail.parentProc.name}
                    </button>
                  ) : (
                    <span className="meta-chip">PPID {detail.proc.ppid}</span>
                  )}
                  {detail.proc.uid !== undefined && (
                    <span className="meta-chip">UID {detail.proc.uid}</span>
                  )}
                  {detail.proc.resmgr_path && (
                    <span className="meta-chip meta-chip--cyan">
                      {detail.proc.resmgr_path}
                    </span>
                  )}
                  {detail.node && (
                    <span className="meta-chip">
                      CPU {detail.node.cpuPct.toFixed(1)}%
                    </span>
                  )}
                  {detail.apsPart && (
                    <span className="meta-chip meta-chip--violet">
                      APS {detail.apsPart.name} ({detail.apsPart.budget_pct}%)
                    </span>
                  )}
                </div>

                {(detail.node?.inDeadlock ||
                  detail.node?.piActive ||
                  detail.piEvents.length > 0) && (
                  <div className="inspector-alert-pills">
                    {detail.node?.inDeadlock && (
                      <span className="pill pill--crimson pulse-badge mono">
                        <AlertOctagon size={11} />
                        IPC deadlock cycle
                      </span>
                    )}
                    {(detail.node?.piActive || detail.piEvents.length > 0) && (
                      <span className="pill pill--cyan mono">
                        <Sparkles size={11} />
                        PI boost{" "}
                        {detail.piEvents[0]
                          ? `${detail.piEvents[0].basePrio}→${detail.piEvents[0].effectivePrio} (+${detail.piEvents[0].boostDelta})`
                          : `${detail.node?.maxBasePrio}→${detail.node?.maxEffectivePrio}`}
                      </span>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                className="btn-icon-close"
                onClick={onClose}
                aria-label="Close inspector"
                title="Close (Esc)"
              >
                <X size={16} />
              </button>
            </div>

            <div className="inspector-body">
              <div className="inspector-actions-row">
                <button
                  type="button"
                  className="btn-inspector btn-inspector--cyan"
                  onClick={() => void onCaptureTrace()}
                  disabled={isReplay || busyAction !== null}
                  title={
                    isReplay
                      ? "Switch to Live or Mock mode to capture a trace burst"
                      : "Capture 1s QNX tracelogger burst"
                  }
                >
                  {capturingTrace ? (
                    <Loader2 size={13} className="spin" />
                  ) : (
                    <Zap size={13} />
                  )}
                  <span>Capture 1s trace</span>
                </button>

                <button
                  type="button"
                  className="btn-inspector btn-inspector--violet"
                  onClick={() =>
                    void onDiagnose(
                      `Inspect process ${detail.proc.name} (PID ${detail.proc.pid}) threads, IPC channels, and priority behavior`
                    )
                  }
                  disabled={diagnosing}
                >
                  {diagnosing ? (
                    <Loader2 size={13} className="spin" />
                  ) : (
                    <Sparkles size={13} />
                  )}
                  <span>Diagnose process</span>
                </button>
              </div>

              {latestTrace && (
                <div className="inspector-trace-strip">
                  <div className="inspector-trace-head mono">
                    <span>
                      <Activity size={11} className="text-cyan" /> Trace burst (
                      {latestTrace.duration_ms}ms)
                    </span>
                    <span className="text-secondary">
                      {latestTrace.context_switches.toLocaleString()} ctx · p99{" "}
                      <strong className="text-cyan">
                        {Math.round(latestTrace.ipc_latency_us.p99)} μs
                      </strong>
                    </span>
                  </div>
                  {detail.traceTalkers.length > 0 ? (
                    <div className="inspector-talkers mono">
                      {detail.traceTalkers.map((tk, i) => (
                        <div key={`${tk.from}-${tk.to}-${i}`} className="talker-row">
                          <span>
                            {tk.from} <span className="text-cyan">→</span>{" "}
                            {tk.to}
                          </span>
                          <span>
                            {tk.count}× ·{" "}
                            <strong className="text-emerald">
                              {Math.round(tk.avg_us)} μs
                            </strong>
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="inspector-trace-none mono">
                      No top talkers matched {detail.proc.name} (
                      {latestTrace.total_events.toLocaleString()} events).
                    </div>
                  )}
                </div>
              )}

              {detail.anomalies.length > 0 && (
                <section className="inspector-section">
                  <div className="cp-sec-label">
                    Active anomalies ({detail.anomalies.length})
                  </div>
                  <div className="anomaly-list">
                    {detail.anomalies.map((a) => (
                      <div
                        key={a.id}
                        className={`anomaly-card anomaly-card--${a.severity}`}
                      >
                        <div className="anomaly-top">
                          {a.severity === "critical" ? (
                            <AlertOctagon size={13} />
                          ) : (
                            <AlertTriangle size={13} />
                          )}
                          <span className="anomaly-kind mono">{a.kind}</span>
                          <span className={`sev-tag sev-tag--${a.severity} mono`}>
                            {a.severity}
                          </span>
                        </div>
                        <div className="anomaly-title">{a.title}</div>
                        <div className="anomaly-summary">{a.summary}</div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Thread table: fixed balanced grid, zero header/value truncation */}
              <section className="inspector-section">
                <div className="cp-sec-label">
                  <span>Threads ({detail.threadsSorted.length})</span>
                  <span className="cp-sec-sub mono">DCMD_PROC_TIDSTATUS</span>
                </div>
                <div className="inspector-table-wrap">
                  <table className="inspector-table inspector-threads-table">
                    <colgroup>
                      <col className="col-tid" />
                      <col className="col-state" />
                      <col className="col-policy" />
                      <col className="col-prio" />
                      <col className="col-cpu" />
                      <col className="col-time" />
                      <col className="col-blocked" />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>TID</th>
                        <th>State</th>
                        <th title="Scheduling policy">Policy</th>
                        <th title="Base → Effective priority">Prio</th>
                        <th title="Last CPU core">CPU</th>
                        <th title="Total CPU time">Time</th>
                        <th>Blocked</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.threadsSorted.map((t) => {
                        const piDelta = t.priority - t.real_priority;
                        const blocked = describeBlocked(
                          t.blocked,
                          detail.pidNameMap
                        );
                        const cpu = formatCpu(t.last_cpu);
                        return (
                          <tr
                            key={t.tid}
                            className={piDelta > 0 ? "row-pi" : undefined}
                          >
                            <td
                              className="mono cell-tid"
                              title={t.name ? `T${t.tid} · ${t.name}` : `T${t.tid}`}
                            >
                              <span className="tid-num">T{t.tid}</span>
                              {t.name && (
                                <span className="tid-name">{t.name}</span>
                              )}
                            </td>
                            <td className="cell-state">
                              <span
                                className={`state-pill state-pill--${stateTone(t.state)} mono`}
                              >
                                {t.state}
                              </span>
                            </td>
                            <td
                              className="mono text-secondary cell-policy"
                              title={t.policy}
                            >
                              {formatPolicy(t.policy)}
                            </td>
                            <td
                              className="mono cell-prio"
                              title={
                                piDelta > 0
                                  ? `Priority Inheritance: base ${t.real_priority} → effective ${t.priority} (+${piDelta})`
                                  : `Base ${t.real_priority}, effective ${t.priority}`
                              }
                            >
                              {piDelta > 0 ? (
                                <span className="prio-pi-wrap">
                                  <span className="text-muted">
                                    {t.real_priority}
                                  </span>
                                  <span className="text-cyan">→</span>
                                  <strong className="text-cyan">
                                    {t.priority}
                                  </strong>
                                  <span className="pi-delta-pill">
                                    +{piDelta}
                                  </span>
                                </span>
                              ) : (
                                <span>
                                  {t.real_priority}
                                  <span className="text-muted">→</span>
                                  {t.priority}
                                </span>
                              )}
                            </td>
                            <td
                              className="mono text-secondary cell-cpu"
                              title={cpu.title}
                            >
                              {cpu.text}
                            </td>
                            <td className="mono text-secondary cell-time">
                              {formatCpuTime(t.sutime_ns)}
                            </td>
                            <td className="mono cell-blocked">
                              {blocked.peerPid ? (
                                <button
                                  type="button"
                                  className="peer-inline-link peer-inline-link--trunc"
                                  onClick={() => onSelectPid(blocked.peerPid!)}
                                  title={`${blocked.tooltip} — click to inspect`}
                                >
                                  {blocked.label}
                                </button>
                              ) : (
                                <span
                                  className={`blocked-trunc ${
                                    blocked.tone === "amber"
                                      ? "text-amber"
                                      : blocked.tone === "cyan"
                                        ? "text-cyan"
                                        : "text-muted"
                                  }`}
                                  title={blocked.tooltip}
                                >
                                  {blocked.label}
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* Opened Channels */}
              <section className="inspector-section">
                <div className="cp-sec-label">
                  <span className="cp-sec-label-main">
                    <Radio size={11} /> Opened channels ({detail.proc.channels.length})
                  </span>
                  <span className="cp-sec-sub mono">DCMD_PROC_CHANNELS</span>
                </div>
                {detail.proc.channels.length === 0 ? (
                  <div className="inspector-muted-box mono">
                    No server channels opened.
                  </div>
                ) : (
                  <div className="inspector-table-wrap">
                    <table className="inspector-table">
                      <thead>
                        <tr>
                          <th>CHID</th>
                          <th>Flags</th>
                          <th>Send Q</th>
                          <th>Recv Q</th>
                          <th>Reply Q</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.proc.channels.map((ch) => (
                          <tr key={ch.chid}>
                            <td className="mono text-cyan">ch:{ch.chid}</td>
                            <td className="mono text-secondary">
                              {formatHexFlags(ch.flags)}
                            </td>
                            <td className="mono">
                              {ch.send_queue !== undefined ? ch.send_queue : "—"}
                            </td>
                            <td className="mono">
                              {ch.receive_queue !== undefined
                                ? ch.receive_queue
                                : "—"}
                            </td>
                            <td className="mono">
                              {ch.reply_queue !== undefined
                                ? ch.reply_queue
                                : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {/* Active IPC Connections — single-row grid so state badge never wraps */}
              <section className="inspector-section">
                <div className="cp-sec-label">
                  <span className="cp-sec-label-main">
                    <Link2 size={11} /> Active IPC connections (
                    {detail.connections.length})
                  </span>
                </div>
                {detail.connections.length === 0 ? (
                  <div className="inspector-muted-box mono">
                    No active SEND/REPLY connections in this frame.
                  </div>
                ) : (
                  <div className="conn-list">
                    {detail.connections.map((c, idx) => {
                      const fdTooltip = [
                        `chid=${c.chid}`,
                        c.coid !== undefined ? `coid=${c.coid}` : null,
                        c.scoid !== undefined ? `scoid=${c.scoid}` : null
                      ]
                        .filter(Boolean)
                        .join(" · ");
                      return (
                        <div
                          key={`${c.direction}-${c.peerPid}-${c.tid}-${c.chid}-${idx}`}
                          className="conn-item conn-item--grid mono"
                        >
                          <span
                            className={`dir-badge dir-badge--${c.direction}`}
                          >
                            {c.direction === "outbound" ? (
                              <>
                                <ArrowUpRight size={10} /> OUT
                              </>
                            ) : (
                              <>
                                <ArrowDownLeft size={10} /> IN
                              </>
                            )}
                          </span>
                          <span className="conn-tid text-muted">T{c.tid}</span>
                          <button
                            type="button"
                            className="peer-chip peer-chip--grid"
                            onClick={() => onSelectPid(c.peerPid)}
                            title={`Inspect ${c.peerName} (PID ${c.peerPid})`}
                          >
                            <span className="peer-chip-name">{c.peerName}</span>
                            <span className="peer-chip-pid">#{c.peerPid}</span>
                          </button>
                          <span className="conn-fds" title={fdTooltip}>
                            <span className="text-cyan">ch:{c.chid}</span>
                            {c.coid !== undefined && (
                              <span className="text-secondary">
                                coid:{c.coid}
                              </span>
                            )}
                            {c.scoid !== undefined && (
                              <span className="text-muted">
                                scoid:{c.scoid}
                              </span>
                            )}
                          </span>
                          <span
                            className={`state-pill conn-state state-pill--${
                              c.state === "SEND" ? "blue" : "cyan"
                            }`}
                          >
                            {c.state}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Child Processes */}
              <section className="inspector-section">
                <div className="cp-sec-label">
                  <span className="cp-sec-label-main">
                    <GitBranch size={11} /> Child processes (
                    {detail.children.length})
                  </span>
                </div>
                {detail.children.length === 0 ? (
                  <div className="inspector-muted-box mono">
                    No child processes.
                  </div>
                ) : (
                  <div className="child-chips">
                    {detail.children.map((ch) => (
                      <button
                        key={ch.pid}
                        type="button"
                        className="child-chip mono"
                        onClick={() => onSelectPid(ch.pid)}
                      >
                        <span className={`role-dot role-dot--${ch.role}`} />
                        <span>{ch.name}</span>
                        <span className="text-muted">#{ch.pid}</span>
                      </button>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

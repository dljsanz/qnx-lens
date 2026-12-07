import { useMemo, useState } from "react";
import type {
  BlockedTarget,
  ProcessInfo,
  ThreadInfo,
  ThreadState,
  TraceSummaryMessage
} from "@qnx-lens/shared";
import {
  Activity,
  ArrowUpRight,
  Cpu,
  ExternalLink,
  FilterX,
  Layers,
  Loader2,
  Search,
  Zap
} from "lucide-react";

export type MatrixTab = "threads" | "trace";

interface ThreadMatrixProps {
  processes: ProcessInfo[];
  latestTrace: TraceSummaryMessage | null;
  selectedPid: number | null;
  onSelectPid: (pid: number | null) => void;
  onInspectPid?: (pid: number) => void;
  activeTab: MatrixTab;
  onTabChange: (tab: MatrixTab) => void;
  busyAction: string | null;
  onCaptureTrace: () => Promise<void>;
}

interface FlatThreadRow {
  pid: number;
  processName: string;
  role: ProcessInfo["role"];
  thread: ThreadInfo;
  piDelta: number;
}

type QuickFilter = "all" | "pi" | "ipc" | "sync";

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
    case "RECEIVE":
    case "NANOSLEEP":
    default:
      return "slate";
  }
}

function formatBlockedTarget(
  blocked: BlockedTarget,
  pidNameMap: Map<number, string>
): { primary: string; secondary?: string; highlight?: "cyan" | "amber" } {
  if (blocked.kind === "none") {
    return { primary: "—" };
  }
  if (blocked.kind === "connect") {
    const pid = blocked.pid ?? 0;
    const chid = blocked.chid ?? 0;
    const targetName = pidNameMap.get(pid);
    return {
      primary: `${pid}:${chid}`,
      secondary: targetName
        ? `${targetName}${blocked.coid !== undefined ? ` (coid ${blocked.coid})` : ""}`
        : blocked.coid !== undefined
          ? `coid ${blocked.coid}`
          : undefined,
      highlight: "cyan"
    };
  }
  if (blocked.kind === "channel") {
    return {
      primary: `chid:${blocked.chid ?? 0}`,
      secondary: "MsgReceivev()"
    };
  }
  if (blocked.kind === "sync") {
    return {
      primary: blocked.sync_id ?? "sync_wait",
      secondary: "mutex/sync",
      highlight: "amber"
    };
  }
  if (blocked.kind === "join") {
    return {
      primary: `join tid:${blocked.tid ?? 0}`
    };
  }
  return { primary: "—" };
}

export function ThreadMatrix({
  processes,
  latestTrace,
  selectedPid,
  onSelectPid,
  onInspectPid,
  activeTab,
  onTabChange,
  busyAction,
  onCaptureTrace
}: ThreadMatrixProps) {
  const [search, setSearch] = useState("");
  const [quickFilter, setQuickFilter] = useState<QuickFilter>("all");

  const pidNameMap = useMemo(() => {
    const m = new Map<number, string>();
    for (const p of processes) m.set(p.pid, p.name);
    return m;
  }, [processes]);

  const allRows = useMemo<FlatThreadRow[]>(() => {
    const rows: FlatThreadRow[] = [];
    for (const proc of processes) {
      for (const t of proc.threads) {
        rows.push({
          pid: proc.pid,
          processName: proc.name,
          role: proc.role,
          thread: t,
          piDelta: t.priority - t.real_priority
        });
      }
    }
    // Sort: PI boosted & critical states first, then by effective priority descending
    rows.sort((a, b) => {
      const aHot = a.piDelta > 0 || a.thread.state === "MUTEX" ? 1 : 0;
      const bHot = b.piDelta > 0 || b.thread.state === "MUTEX" ? 1 : 0;
      if (bHot !== aHot) return bHot - aHot;
      if (b.thread.priority !== a.thread.priority) {
        return b.thread.priority - a.thread.priority;
      }
      return a.pid - b.pid || a.thread.tid - b.thread.tid;
    });
    return rows;
  }, [processes]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allRows.filter((row) => {
      if (selectedPid !== null && row.pid !== selectedPid) return false;
      if (quickFilter === "pi" && row.piDelta <= 0) return false;
      if (
        quickFilter === "ipc" &&
        row.thread.state !== "SEND" &&
        row.thread.state !== "REPLY" &&
        row.thread.state !== "RECEIVE"
      ) {
        return false;
      }
      if (
        quickFilter === "sync" &&
        row.thread.state !== "MUTEX" &&
        row.thread.state !== "CONDVAR" &&
        row.thread.state !== "SEM" &&
        row.thread.blocked.kind !== "sync"
      ) {
        return false;
      }
      if (!q) return true;
      return (
        row.processName.toLowerCase().includes(q) ||
        String(row.pid).includes(q) ||
        (row.thread.name ?? "").toLowerCase().includes(q) ||
        row.thread.state.toLowerCase().includes(q) ||
        (row.thread.blocked.sync_id ?? "").toLowerCase().includes(q)
      );
    });
  }, [allRows, quickFilter, search, selectedPid]);

  const piCount = useMemo(
    () => allRows.filter((r) => r.piDelta > 0).length,
    [allRows]
  );

  const selectedName =
    selectedPid !== null ? pidNameMap.get(selectedPid) ?? `PID ${selectedPid}` : null;

  const traceCallMax = latestTrace
    ? Math.max(
        1,
        latestTrace.ipc_calls.msg_sendv,
        latestTrace.ipc_calls.msg_receivev,
        latestTrace.ipc_calls.msg_replyv,
        latestTrace.ipc_calls.pulses
      )
    : 1;

  const traceLatMax = latestTrace
    ? Math.max(
        100,
        latestTrace.ipc_latency_us.max,
        latestTrace.ipc_latency_us.p99
      )
    : 100;

  return (
    <section className="panel matrix-panel">
      <div className="panel-header matrix-header">
        <div className="tab-strip" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "threads"}
            className={`tab-btn ${activeTab === "threads" ? "is-active" : ""}`}
            onClick={() => onTabChange("threads")}
          >
            <Layers size={13} />
            <span>Threads</span>
            <span className="tab-count mono">{filteredRows.length}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "trace"}
            className={`tab-btn ${activeTab === "trace" ? "is-active" : ""}`}
            onClick={() => onTabChange("trace")}
          >
            <Activity size={13} />
            <span>Trace burst</span>
            {latestTrace ? (
              <span className="tab-count tab-count--cyan mono">
                {latestTrace.total_events.toLocaleString()}
              </span>
            ) : (
              <span className="tab-count mono">—</span>
            )}
          </button>
        </div>

        {activeTab === "threads" && (
          <div className="matrix-toolbar">
            {selectedPid !== null && (
              <button
                type="button"
                className="btn-chip btn-chip--cyan"
                onClick={() => onSelectPid(null)}
              >
                <FilterX size={11} />
                <span className="mono">{selectedName}</span>
              </button>
            )}

            <div className="filter-pills">
              {(
                [
                  ["all", "All"],
                  ["pi", `PI ↑ (${piCount})`],
                  ["ipc", "IPC"],
                  ["sync", "Mutex"]
                ] as Array<[QuickFilter, string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`filter-pill mono ${quickFilter === id ? "is-active" : ""}`}
                  onClick={() => setQuickFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="search-box">
              <Search size={12} className="search-icon" />
              <input
                type="text"
                className="search-input mono"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter PID, proc"
                aria-label="Filter threads"
              />
            </div>
          </div>
        )}
      </div>

      {activeTab === "threads" ? (
        <div className="table-scroll">
          <table className="thread-table">
            <thead>
              <tr>
                <th>PID</th>
                <th>Process</th>
                <th>TID</th>
                <th>State</th>
                <th>Policy</th>
                <th>Priority</th>
                <th>CPU</th>
                <th>Blocked on</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="table-empty mono">
                    No matching threads
                  </td>
                </tr>
              ) : (
                filteredRows.map(({ pid, processName, role, thread, piDelta }) => {
                  const tone = stateTone(thread.state);
                  const blocked = formatBlockedTarget(thread.blocked, pidNameMap);
                  const isBoosted = piDelta > 0;
                  const isSelected = selectedPid === pid;

                  return (
                    <tr
                      key={`${pid}-${thread.tid}`}
                      className={`${isBoosted ? "row-pi" : ""} ${
                        thread.state === "MUTEX" ? "row-mutex" : ""
                      } ${isSelected ? "row-selected" : ""}`}
                      onClick={() => onSelectPid(isSelected ? null : pid)}
                    >
                      <td className="mono text-secondary">{pid}</td>
                      <td>
                        <div className="proc-cell">
                          <span className={`role-dot role-dot--${role}`} />
                          <button
                            type="button"
                            className="proc-inspect-link"
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectPid(pid);
                              onInspectPid?.(pid);
                            }}
                            title={`Inspect ${processName} (PID ${pid}) threads, channels & IPC connections`}
                          >
                            <span className="proc-name">{processName}</span>
                            <ExternalLink size={10} className="proc-inspect-icon" />
                          </button>
                        </div>
                      </td>
                      <td className="mono">
                        <span className="tid-num">T{thread.tid}</span>
                        {thread.name && (
                          <span className="tid-name">{thread.name}</span>
                        )}
                      </td>
                      <td>
                        <span className={`state-pill state-pill--${tone} mono`}>
                          {thread.state}
                        </span>
                      </td>
                      <td className="mono text-secondary">{thread.policy}</td>
                      <td className="mono">
                        {isBoosted ? (
                          <span className="prio-pi-wrap">
                            <span className="text-muted">
                              {thread.real_priority}
                            </span>
                            <span className="text-cyan">→</span>
                            <strong className="text-cyan">
                              {thread.priority}
                            </strong>
                            <span className="pi-delta-pill">
                              <ArrowUpRight size={10} />
                              PI +{piDelta}
                            </span>
                          </span>
                        ) : (
                          <span className="text-primary">
                            {thread.real_priority}
                            <span className="text-muted">→</span>
                            {thread.priority}
                          </span>
                        )}
                      </td>
                      <td className="mono text-secondary">
                        <span className="cpu-badge">
                          <Cpu size={10} />C{thread.last_cpu}
                        </span>
                      </td>
                      <td className="mono">
                        <span
                          className={
                            blocked.highlight === "cyan"
                              ? "text-cyan"
                              : blocked.highlight === "amber"
                                ? "text-amber"
                                : "text-muted"
                          }
                        >
                          {blocked.primary}
                        </span>
                        {blocked.secondary && (
                          <span className="blocked-sub">
                            {" "}
                            · {blocked.secondary}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="trace-view">
          {!latestTrace ? (
            <div className="trace-empty">
              <div className="trace-empty-title">No trace burst captured</div>
              <button
                type="button"
                className="btn-primary-cyan"
                onClick={() => void onCaptureTrace()}
                disabled={busyAction !== null}
              >
                {busyAction === "trace" ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <Zap size={14} />
                )}
                <span>Capture 1s trace</span>
              </button>
            </div>
          ) : (
            <div className="trace-grid">
              <div className="trace-kpis">
                <div className="trace-kpi">
                  <span className="kpi-label">Window</span>
                  <span className="trace-kpi-val mono">
                    {latestTrace.duration_ms} ms
                  </span>
                </div>
                <div className="trace-kpi">
                  <span className="kpi-label">Events</span>
                  <span className="trace-kpi-val mono text-cyan">
                    {latestTrace.total_events.toLocaleString()}
                  </span>
                </div>
                <div className="trace-kpi">
                  <span className="kpi-label">Context switches</span>
                  <span className="trace-kpi-val mono text-primary">
                    {latestTrace.context_switches.toLocaleString()}
                  </span>
                </div>
                <div className="trace-kpi">
                  <span className="kpi-label">Trace ID</span>
                  <span className="trace-kpi-val trace-kpi-val--sm mono text-secondary">
                    {latestTrace.id}
                  </span>
                </div>
              </div>

              <div className="trace-columns">
                {/* IPC Calls Histogram */}
                <div className="trace-card">
                  <div className="trace-card-title">IPC syscalls</div>
                  {(
                    [
                      ["MSG_SENDV", latestTrace.ipc_calls.msg_sendv, "cyan"],
                      ["MSG_RECEIVEV", latestTrace.ipc_calls.msg_receivev, "blue"],
                      ["MSG_REPLYV", latestTrace.ipc_calls.msg_replyv, "emerald"],
                      ["PULSES", latestTrace.ipc_calls.pulses, "violet"]
                    ] as const
                  ).map(([label, count, tone]) => (
                    <div key={label} className="metric-bar-row">
                      <div className="metric-bar-head mono">
                        <span>{label}</span>
                        <strong>{count.toLocaleString()}</strong>
                      </div>
                      <div className="metric-bar-track">
                        <div
                          className={`metric-bar-fill metric-bar-fill--${tone}`}
                          style={{
                            width: `${Math.max(3, (count / traceCallMax) * 100)}%`
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>

                {/* IPC Latency Percentiles */}
                <div className="trace-card">
                  <div className="trace-card-title">IPC latency (μs)</div>
                  {(
                    [
                      ["p50", latestTrace.ipc_latency_us.p50],
                      ["p95", latestTrace.ipc_latency_us.p95],
                      ["p99", latestTrace.ipc_latency_us.p99],
                      ["max", latestTrace.ipc_latency_us.max]
                    ] as const
                  ).map(([label, val]) => {
                    const tone =
                      val >= 20000
                        ? "crimson"
                        : val >= 2000
                          ? "amber"
                          : "emerald";
                    return (
                      <div key={label} className="metric-bar-row">
                        <div className="metric-bar-head mono">
                          <span>{label.toUpperCase()}</span>
                          <strong className={`text-${tone}`}>
                            {Math.round(val).toLocaleString()} μs
                          </strong>
                        </div>
                        <div className="metric-bar-track">
                          <div
                            className={`metric-bar-fill metric-bar-fill--${tone}`}
                            style={{
                              width: `${Math.max(3, (val / traceLatMax) * 100)}%`
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Top IPC Talkers */}
                <div className="trace-card">
                  <div className="trace-card-title">Top talkers</div>
                  {latestTrace.top_talkers.length === 0 ? (
                    <div className="empty-mini mono">No talker pairs</div>
                  ) : (
                    <div className="talkers-list">
                      {latestTrace.top_talkers.map((t, i) => (
                        <div key={`${t.from}-${t.to}-${i}`} className="talker-row mono">
                          <span className="talker-pair">
                            {t.from} <span className="text-cyan">→</span> {t.to}
                          </span>
                          <span className="talker-meta">
                            {t.count}× ·{" "}
                            <strong
                              className={
                                t.avg_us >= 5000
                                  ? "text-crimson"
                                  : t.avg_us >= 1000
                                    ? "text-amber"
                                    : "text-emerald"
                              }
                            >
                              {Math.round(t.avg_us)}μs
                            </strong>
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

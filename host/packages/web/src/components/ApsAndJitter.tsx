import { useMemo } from "react";
import type {
  ApsPartition,
  IpcNode,
  JitterPoint,
  RigMetrics
} from "@qnx-lens/shared";
import { AlertTriangle, Shield } from "lucide-react";

interface ApsAndJitterProps {
  rigMetrics: RigMetrics | undefined;
  jitterHistory: JitterPoint[];
  apsEnabled: boolean;
  apsPartitions: ApsPartition[];
  nodes: IpcNode[];
}

const HARD_DEADLINE_US = 20000;
const CHART_W = 420;
const CHART_H = 120;
const PAD_L = 42;
const PAD_R = 12;
const PAD_T = 12;
const PAD_B = 18;

function formatUs(us: number): string {
  if (us >= 10000) return `${(us / 1000).toFixed(1)} ms`;
  return `${Math.round(us).toLocaleString()} μs`;
}

export function ApsAndJitter({
  rigMetrics,
  jitterHistory,
  apsEnabled,
  apsPartitions,
  nodes
}: ApsAndJitterProps) {
  const lastUs = rigMetrics?.brake_last_latency_us ?? 0;
  const p99Us = rigMetrics?.brake_p99_us ?? 0;
  const misses = rigMetrics?.deadline_misses ?? 0;
  const loopHz = rigMetrics?.brake_loop_hz ?? 50;

  const healthTone: "emerald" | "amber" | "crimson" =
    lastUs >= HARD_DEADLINE_US || rigMetrics?.active_fault === "ipc_deadlock"
      ? "crimson"
      : lastUs >= 2000 || p99Us >= 5000
        ? "amber"
        : "emerald";

  const chart = useMemo(() => {
    const plotW = CHART_W - PAD_L - PAD_R;
    const plotH = CHART_H - PAD_T - PAD_B;
    const points = jitterHistory.slice(-90);
    const maxSample = points.reduce(
      (acc, p) => Math.max(acc, p.lastUs, p.p99Us),
      0
    );
    const maxY = Math.max(HARD_DEADLINE_US * 1.2, maxSample * 1.12);

    const toX = (i: number, total: number) =>
      total <= 1 ? PAD_L + plotW : PAD_L + (i / (total - 1)) * plotW;
    const toY = (val: number) =>
      PAD_T + plotH - Math.min(1, Math.max(0, val / maxY)) * plotH;

    const coords = points.map((p, idx) => ({
      x: toX(idx, points.length),
      y: toY(p.lastUs),
      p99Y: toY(p.p99Us),
      point: p
    }));

    const linePath = coords
      .map((c, i) => `${i === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
      .join(" ");

    const areaPath =
      coords.length > 0
        ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(PAD_T + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(PAD_T + plotH).toFixed(1)} Z`
        : "";

    const p99Path = coords
      .map(
        (c, i) => `${i === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.p99Y.toFixed(1)}`
      )
      .join(" ");

    const deadlineY = toY(HARD_DEADLINE_US);
    const oneMsY = toY(1000);
    const midY = toY(maxY / 2);
    const latest = coords.length > 0 ? coords[coords.length - 1] : null;

    return {
      plotW,
      plotH,
      maxY,
      coords,
      linePath,
      areaPath,
      p99Path,
      deadlineY,
      oneMsY,
      midY,
      latest
    };
  }, [jitterHistory]);

  const strokeColor =
    healthTone === "crimson"
      ? "var(--crimson)"
      : healthTone === "amber"
        ? "var(--amber)"
        : "var(--emerald)";

  const anySaturated = apsPartitions.some(
    (p) => p.budget_pct > 0 && p.usage_pct >= p.budget_pct * 0.92
  );

  const sortedNodesByCpu = useMemo(
    () => [...nodes].sort((a, b) => b.cpuPct - a.cpuPct).slice(0, 5),
    [nodes]
  );

  return (
    <section className="panel aps-jitter-panel">
      {/* Upper Half: 50Hz Brake Loop Jitter */}
      <div className="subpanel">
        <div className="panel-header">
          <div className="panel-title-group">
            <h2 className="panel-title">brake_ctrl · {loopHz} Hz latency</h2>
          </div>
          <span className={`pill pill--${healthTone} mono`}>
            {healthTone === "crimson"
              ? "Deadline miss"
              : healthTone === "amber"
                ? "Elevated"
                : "Nominal"}
          </span>
        </div>

        <div className="kpi-row">
          <div className="kpi-cell">
            <span className="kpi-label">Current</span>
            <span className={`kpi-val mono text-${healthTone}`}>
              {formatUs(lastUs)}
            </span>
          </div>
          <div className="kpi-cell">
            <span className="kpi-label">p99</span>
            <span
              className={`kpi-val mono ${
                p99Us >= HARD_DEADLINE_US
                  ? "text-crimson"
                  : p99Us >= 2000
                    ? "text-amber"
                    : "text-primary"
              }`}
            >
              {formatUs(p99Us)}
            </span>
          </div>
          <div className="kpi-cell">
            <span className="kpi-label">Misses</span>
            <span
              className={`kpi-val mono ${
                misses > 0 ? "text-crimson" : "text-primary"
              }`}
            >
              {misses}
            </span>
          </div>
        </div>

        <div className="sparkline-wrap">
          <svg
            className="sparkline-svg"
            viewBox={`0 0 ${CHART_W} ${CHART_H}`}
            role="img"
            aria-label="brake_ctrl 50 Hz latency chart"
          >
            <defs>
              <linearGradient id="jitter-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={strokeColor} stopOpacity="0.26" />
                <stop offset="100%" stopColor={strokeColor} stopOpacity="0.02" />
              </linearGradient>
            </defs>

            <line
              x1={PAD_L}
              y1={PAD_T}
              x2={CHART_W - PAD_R}
              y2={PAD_T}
              stroke="var(--chart-grid)"
              strokeWidth={1}
            />
            <line
              x1={PAD_L}
              y1={chart.midY}
              x2={CHART_W - PAD_R}
              y2={chart.midY}
              stroke="var(--chart-grid-sub)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
            <line
              x1={PAD_L}
              y1={chart.oneMsY}
              x2={CHART_W - PAD_R}
              y2={chart.oneMsY}
              stroke="var(--emerald-border)"
              strokeOpacity={0.5}
              strokeDasharray="2 3"
              strokeWidth={1}
            />
            <line
              x1={PAD_L}
              y1={PAD_T + chart.plotH}
              x2={CHART_W - PAD_R}
              y2={PAD_T + chart.plotH}
              stroke="var(--chart-axis-line)"
              strokeWidth={1}
            />

            <text x={PAD_L - 6} y={PAD_T + 4} textAnchor="end" className="svg-axis">
              {formatUs(chart.maxY)}
            </text>
            <text
              x={PAD_L - 6}
              y={chart.deadlineY + 3}
              textAnchor="end"
              className="svg-axis svg-axis--crimson"
            >
              20ms
            </text>
            <text
              x={PAD_L - 6}
              y={PAD_T + chart.plotH + 3}
              textAnchor="end"
              className="svg-axis"
            >
              0
            </text>

            <line
              x1={PAD_L}
              y1={chart.deadlineY}
              x2={CHART_W - PAD_R}
              y2={chart.deadlineY}
              stroke="var(--crimson)"
              strokeWidth={1.2}
              strokeDasharray="5 4"
            />
            <text
              x={CHART_W - PAD_R - 2}
              y={chart.deadlineY - 4}
              textAnchor="end"
              className="svg-deadline-tag"
            >
              20 ms deadline
            </text>

            {chart.areaPath && (
              <path d={chart.areaPath} fill="url(#jitter-fill)" />
            )}
            {chart.p99Path && (
              <path
                d={chart.p99Path}
                fill="none"
                stroke="var(--chart-p99-stroke)"
                strokeWidth={1}
                strokeDasharray="2 3"
              />
            )}
            {chart.linePath && (
              <path
                d={chart.linePath}
                fill="none"
                stroke={strokeColor}
                strokeWidth={1.9}
                strokeLinejoin="round"
              />
            )}

            {chart.latest && (
              <g>
                <circle
                  cx={chart.latest.x}
                  cy={chart.latest.y}
                  r={5}
                  fill={strokeColor}
                  fillOpacity={0.25}
                />
                <circle
                  cx={chart.latest.x}
                  cy={chart.latest.y}
                  r={2.8}
                  fill={strokeColor}
                  stroke="var(--bg-surface)"
                  strokeWidth={1}
                />
              </g>
            )}

            <text x={PAD_L} y={CHART_H - 3} className="svg-axis">
              -{jitterHistory.length} samples
            </text>
            <text
              x={CHART_W - PAD_R}
              y={CHART_H - 3}
              textAnchor="end"
              className="svg-axis"
            >
              now
            </text>
          </svg>
        </div>
      </div>

      <div className="panel-divider" />

      {/* Lower Half: APS Partition Budgets or POSIX RT CPU Breakdown */}
      <div className="subpanel">
        <div className="panel-header">
          <div className="panel-title-group">
            <h2 className="panel-title">
              {apsEnabled && apsPartitions.length > 0
                ? "APS budgets"
                : "POSIX RT CPU"}
            </h2>
          </div>
          <span className="pill pill--muted mono">
            {apsEnabled && apsPartitions.length > 0
              ? "SCHED_APS"
              : "APS off · FIFO/RR"}
          </span>
        </div>

        {apsEnabled && apsPartitions.length > 0 ? (
          <div className="aps-list">
            {apsPartitions.map((part) => {
              const ratio =
                part.budget_pct > 0 ? part.usage_pct / part.budget_pct : 0;
              const isBankrupt = part.bankruptcies > 0;
              const isSaturated = ratio >= 0.92;
              const isProtectedSafety =
                anySaturated &&
                !isSaturated &&
                /safety|brake/i.test(part.name);

              const barTone = isBankrupt
                ? "crimson"
                : isSaturated
                  ? "amber"
                  : /safety|brake/i.test(part.name)
                    ? "emerald"
                    : "cyan";

              const fillWidth = Math.min(100, Math.max(1.5, part.usage_pct));
              const budgetTick = Math.min(100, Math.max(0, part.budget_pct));

              return (
                <div key={part.id} className="aps-row">
                  <div className="aps-row-top">
                    <div className="aps-name-group">
                      <span className="aps-id mono">P{part.id}</span>
                      <span className="aps-name">{part.name}</span>
                      {isBankrupt && (
                        <span className="mini-tag mini-tag--crimson mono">
                          <AlertTriangle size={10} />
                          Bankrupt ×{part.bankruptcies}
                        </span>
                      )}
                      {!isBankrupt && isSaturated && (
                        <span className="mini-tag mini-tag--amber mono">
                          At cap
                        </span>
                      )}
                      {isProtectedSafety && (
                        <span className="mini-tag mini-tag--emerald mono">
                          <Shield size={10} />
                          Isolated
                        </span>
                      )}
                    </div>
                    <span className="aps-numbers mono">
                      <strong className={`text-${barTone}`}>
                        {part.usage_pct.toFixed(1)}%
                      </strong>
                      <span className="text-muted">
                        {" "}
                        / {part.budget_pct.toFixed(0)}%
                      </span>
                    </span>
                  </div>

                  <div
                    className="aps-bar-track"
                    title={`Usage ${part.usage_pct.toFixed(1)}% / Budget ${part.budget_pct}%`}
                  >
                    <div
                      className={`aps-bar-fill aps-bar-fill--${barTone}`}
                      style={{ width: `${fillWidth}%` }}
                    />
                    <div
                      className="aps-budget-tick"
                      style={{ left: `${budgetTick}%` }}
                      title={`Budget ${part.budget_pct}%`}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="aps-list">
            {sortedNodesByCpu.length === 0 ? (
              <div className="empty-mini mono">No CPU samples yet</div>
            ) : (
              sortedNodesByCpu.map((n) => (
                <div key={n.pid} className="aps-row">
                  <div className="aps-row-top">
                    <div className="aps-name-group">
                      <span className="aps-id mono">P{n.maxEffectivePrio}</span>
                      <span className="aps-name">{n.name}</span>
                      <span className="mini-tag mini-tag--muted mono">
                        {n.role}
                      </span>
                    </div>
                    <span className="aps-numbers mono">
                      <strong className="text-primary">
                        {n.cpuPct.toFixed(1)}%
                      </strong>
                    </span>
                  </div>
                  <div className="aps-bar-track">
                    <div
                      className={`aps-bar-fill aps-bar-fill--${
                        n.role === "safety"
                          ? "emerald"
                          : n.role === "noncritical"
                            ? "amber"
                            : "cyan"
                      }`}
                      style={{
                        width: `${Math.min(100, Math.max(1.5, n.cpuPct))}%`
                      }}
                    />
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}

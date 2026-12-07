import { useState } from "react";
import type {
  AnomalyItem,
  DiagnosisResult,
  EvidenceRef,
  FaultScenario,
  PriorityInheritanceEvent
} from "@qnx-lens/shared";
import {
  AlertOctagon,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Cpu,
  History,
  Info,
  Loader2,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Wrench
} from "lucide-react";
import type { RecoveryVerification } from "../hooks/useTelemetry";
import { activeHistoryIndex, useTimeTravelState } from "../lib/timeTravelStore";
import { CCodeBlock, DiffViewer } from "./DiffViewer";
import { IncidentReportPanel } from "./IncidentReportPanel";

interface CopilotDrawerProps {
  anomalies: AnomalyItem[];
  piEvents: PriorityInheritanceEvent[];
  activeFault: FaultScenario;
  mode: "live" | "mock" | "replay";
  diagnosis: DiagnosisResult | null;
  diagnosing: boolean;
  busyAction: string | null;
  recovery: RecoveryVerification | null;
  onDiagnose: (question?: string) => Promise<DiagnosisResult | null>;
  onClearAndVerify: () => Promise<void>;
  onSelectPid: (pid: number | null) => void;
}

const QUICK_PROMPTS = [
  "Why did brake_ctrl miss its deadline?",
  "Trace the IPC wait-for chain",
  "How is Priority Inheritance protecting RT?"
];

function refStateTone(state?: string): string {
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
    default:
      return "slate";
  }
}

function EvidenceChip({
  item,
  onSelectPid
}: {
  item: EvidenceRef;
  onSelectPid: (pid: number | null) => void;
}) {
  const titleParts = [
    item.label,
    `PID ${item.pid}`,
    item.tid !== undefined ? `TID ${item.tid}` : null,
    item.chid !== undefined ? `chid ${item.chid}` : null,
    item.coid !== undefined ? `coid ${item.coid}` : null
  ].filter(Boolean);

  return (
    <button
      type="button"
      className="ev-chip mono"
      onClick={() => onSelectPid(item.pid)}
      title={`${titleParts.join(" · ")} — open Process Deep-Dive`}
    >
      <span className="ev-chip-name">
        {item.processName ?? `PID ${item.pid}`}
      </span>
      <span className="ev-chip-meta">
        <span>pid:{item.pid}</span>
        {item.tid !== undefined && <span>T{item.tid}</span>}
        {item.chid !== undefined && <span>ch:{item.chid}</span>}
      </span>
      {item.state && (
        <span className={`ev-chip-state ev-chip-state--${refStateTone(item.state)}`}>
          {item.state}
        </span>
      )}
      <ArrowUpRight size={11} className="ev-chip-arrow" />
    </button>
  );
}

export function CopilotDrawer({
  anomalies,
  piEvents,
  activeFault,
  mode,
  diagnosis,
  diagnosing,
  busyAction,
  recovery,
  onDiagnose,
  onClearAndVerify,
  onSelectPid
}: CopilotDrawerProps) {
  const [question, setQuestion] = useState("");
  const [lastQuestion, setLastQuestion] = useState<string | undefined>(undefined);
  const tt = useTimeTravelState();

  const activeIndex = activeHistoryIndex(tt);
  const hasIssue = anomalies.length > 0 || activeFault !== "none";
  const isVerifying = busyAction === "verify";
  const isReplay = mode === "replay";

  const triggerDiagnose = async (q?: string) => {
    const trimmed = q?.trim() ? q.trim() : undefined;
    setLastQuestion(trimmed);
    await onDiagnose(trimmed);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await triggerDiagnose(question);
  };

  const fixPatches = diagnosis?.fixPatches ?? [];
  const evidenceRefs = diagnosis?.evidenceRefs ?? [];
  const diagFrameStale =
    diagnosis !== null &&
    ((activeIndex ?? null) !== tt.diagnosisIndex);

  return (
    <aside className="copilot-drawer" aria-label="QNX Runtime AI Copilot">
      <div className="copilot-head">
        <div className="panel-title-group">
          <div className="copilot-icon">
            <Bot size={15} />
          </div>
          <div>
            <h2 className="panel-title">AI Copilot</h2>
            <div className="copilot-sub mono">
              Deterministic rules · hybrid LLM
            </div>
          </div>
        </div>
        <span
          className={`pill mono ${
            anomalies.some((a) => a.severity === "critical")
              ? "pill--crimson pulse-badge"
              : anomalies.length > 0
                ? "pill--amber"
                : "pill--emerald"
          }`}
        >
          {anomalies.length === 0
            ? "Nominal"
            : `${anomalies.length} ${anomalies.length === 1 ? "issue" : "issues"}`}
        </span>
      </div>

      <div className="copilot-body">
        {/* Live Detected Anomalies */}
        <section className="copilot-section">
          <div className="cp-sec-label">
            <span>Active anomalies</span>
            {activeIndex !== undefined && (
              <span className="cp-frame-pill mono">
                <History size={10} /> Frame #{activeIndex}
              </span>
            )}
          </div>
          {anomalies.length === 0 ? (
            <div className="healthy-card">
              <ShieldCheck size={16} className="text-emerald" />
              <div>
                <div className="healthy-title">QNX invariants nominal</div>
                <div className="healthy-sub mono">
                  {piEvents.length > 0
                    ? `${piEvents.length} active PI boost${piEvents.length > 1 ? "s" : ""}`
                    : "0 deadlocks · 0 inversions · 0 APS bankruptcies"}
                </div>
              </div>
            </div>
          ) : (
            <div className="anomaly-list">
              {anomalies.map((item) => {
                const Icon =
                  item.severity === "critical"
                    ? AlertOctagon
                    : item.severity === "warning"
                      ? AlertTriangle
                      : Info;
                return (
                  <div
                    key={item.id}
                    className={`anomaly-card anomaly-card--${item.severity}`}
                  >
                    <div className="anomaly-top">
                      <Icon size={14} />
                      <span className="anomaly-kind mono">{item.kind}</span>
                      <span className={`sev-tag sev-tag--${item.severity} mono`}>
                        {item.severity}
                      </span>
                    </div>
                    <div className="anomaly-title">{item.title}</div>
                    <div className="anomaly-summary">{item.summary}</div>
                    {item.involvedNames.length > 0 && (
                      <div className="anomaly-procs">
                        {item.involvedNames.map((name, idx) => {
                          const pid = item.involvedPids[idx];
                          return (
                            <button
                              key={`${item.id}-${name}-${idx}`}
                              type="button"
                              className="proc-tag mono"
                              onClick={() =>
                                pid !== undefined && onSelectPid(pid)
                              }
                              title="Open Process Deep-Dive"
                            >
                              {name}
                              {pid !== undefined ? `:${pid}` : ""}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Action Controls: Diagnose + Clear & Verify Recovery */}
        <section className="copilot-section">
          <div className="cp-sec-label">
            <span>Diagnosis &amp; remediation</span>
          </div>

          <form className="copilot-form" onSubmit={(e) => void handleSubmit(e)}>
            <div className="question-row">
              <input
                type="text"
                className="question-input"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask about this frame (optional)…"
                aria-label="Ask QNX Runtime AI Copilot"
              />
              <button
                type="submit"
                className="btn-icon-send"
                disabled={diagnosing}
                title="Diagnose"
              >
                {diagnosing ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <Send size={14} />
                )}
              </button>
            </div>
          </form>

          <div className="quick-prompts">
            {QUICK_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="prompt-chip"
                onClick={() => {
                  setQuestion(prompt);
                  void triggerDiagnose(prompt);
                }}
                disabled={diagnosing}
              >
                {prompt}
              </button>
            ))}
          </div>

          <div className="copilot-cta-stack">
            <button
              type="button"
              className="btn-diagnose"
              onClick={() => void triggerDiagnose(question)}
              disabled={diagnosing}
            >
              {diagnosing ? (
                <Loader2 size={15} className="spin" />
              ) : (
                <Sparkles size={15} />
              )}
              <span>
                {diagnosing
                  ? "Analyzing /proc & Wait-For DAG…"
                  : activeIndex !== undefined
                    ? `Diagnose frame #${activeIndex}`
                    : "Diagnose current state"}
              </span>
            </button>

            <button
              type="button"
              className={`btn-verify ${hasIssue ? "is-highlighted" : ""}`}
              onClick={() => void onClearAndVerify()}
              disabled={isReplay || isVerifying || busyAction !== null}
              title={
                isReplay
                  ? "Switch to Mock or Live mode to clear faults"
                  : "Write fault=none to /dev/qnxlens and verify recovery"
              }
            >
              {isVerifying ? (
                <Loader2 size={15} className="spin" />
              ) : (
                <RotateCcw size={15} />
              )}
              <span>
                {isVerifying
                  ? "Clearing fault & verifying <1ms…"
                  : "Clear fault & verify recovery"}
              </span>
            </button>
          </div>

          {/* Before vs After Recovery Proof Card */}
          {recovery && (
            <div className={`recovery-card recovery-card--${recovery.status}`}>
              <div className="recovery-head">
                <div className="recovery-title-wrap">
                  {recovery.status === "verifying" ? (
                    <Loader2 size={13} className="spin text-cyan" />
                  ) : recovery.status === "verified" ? (
                    <CheckCircle2 size={13} className="text-emerald" />
                  ) : (
                    <AlertTriangle size={13} className="text-amber" />
                  )}
                  <span className="mono recovery-title">
                    BEFORE vs AFTER RECOVERY PROOF
                  </span>
                </div>
                <span
                  className={`recovery-badge mono recovery-badge--${recovery.status}`}
                >
                  {recovery.status === "verifying"
                    ? "VERIFYING"
                    : recovery.status === "verified"
                      ? `VERIFIED · ${recovery.elapsedMs}ms`
                      : recovery.status === "partial"
                        ? "SETTLING"
                        : "ERROR"}
                </span>
              </div>

              {recovery.status === "verifying" ? (
                <div className="recovery-msg">{recovery.message}</div>
              ) : (
                <div className="recovery-proof-grid mono">
                  <div className="proof-row">
                    <span className="proof-label">Brake p99</span>
                    <span className="proof-val">
                      <span className="text-muted">
                        {Math.round(recovery.before.brakeP99Us).toLocaleString()} μs
                      </span>
                      <span className="proof-arrow">→</span>
                      <strong
                        className={
                          recovery.after.brakeP99Us < 2000
                            ? "text-emerald"
                            : "text-amber"
                        }
                      >
                        {Math.round(recovery.after.brakeP99Us).toLocaleString()} μs
                      </strong>
                    </span>
                    {recovery.delta.p99ReductionPct > 0 ? (
                      <span className="proof-delta proof-delta--emerald">
                        -{recovery.delta.p99ReductionPct.toFixed(1)}%
                      </span>
                    ) : (
                      <span className="proof-delta proof-delta--muted">
                        0.0%
                      </span>
                    )}
                  </div>

                  <div className="proof-row">
                    <span className="proof-label">Brake last</span>
                    <span className="proof-val">
                      <span className="text-muted">
                        {Math.round(recovery.before.brakeLastUs).toLocaleString()} μs
                      </span>
                      <span className="proof-arrow">→</span>
                      <strong
                        className={
                          recovery.after.brakeLastUs < 1000
                            ? "text-emerald"
                            : "text-amber"
                        }
                      >
                        {Math.round(recovery.after.brakeLastUs).toLocaleString()} μs
                      </strong>
                    </span>
                    {recovery.delta.lastReductionPct > 0 ? (
                      <span className="proof-delta proof-delta--emerald">
                        -{recovery.delta.lastReductionPct.toFixed(1)}%
                      </span>
                    ) : (
                      <span className="proof-delta proof-delta--muted">
                        &lt;1ms
                      </span>
                    )}
                  </div>

                  <div className="proof-row">
                    <span className="proof-label">Deadlocks</span>
                    <span className="proof-val">
                      <span className="text-muted">
                        {recovery.before.deadlocks}
                      </span>
                      <span className="proof-arrow">→</span>
                      <strong
                        className={
                          recovery.after.deadlocks === 0
                            ? "text-emerald"
                            : "text-crimson"
                        }
                      >
                        {recovery.after.deadlocks}
                      </strong>
                    </span>
                    <span
                      className={`proof-delta ${
                        recovery.after.deadlocks === 0
                          ? "proof-delta--emerald"
                          : "proof-delta--crimson"
                      }`}
                    >
                      {recovery.delta.deadlocksResolved > 0
                        ? `-${recovery.delta.deadlocksResolved} FIXED`
                        : recovery.after.deadlocks === 0
                          ? "CLEAR"
                          : "ACTIVE"}
                    </span>
                  </div>

                  <div className="proof-row">
                    <span className="proof-label">Anomalies</span>
                    <span className="proof-val">
                      <span className="text-muted">
                        {recovery.before.anomalies}
                      </span>
                      <span className="proof-arrow">→</span>
                      <strong
                        className={
                          recovery.after.anomalies === 0
                            ? "text-emerald"
                            : "text-amber"
                        }
                      >
                        {recovery.after.anomalies}
                      </strong>
                    </span>
                    <span
                      className={`proof-delta ${
                        recovery.after.anomalies === 0
                          ? "proof-delta--emerald"
                          : "proof-delta--amber"
                      }`}
                    >
                      {recovery.delta.anomaliesResolved > 0
                        ? `-${recovery.delta.anomaliesResolved} CLEARED`
                        : recovery.after.anomalies === 0
                          ? "NOMINAL"
                          : `${recovery.after.anomalies} LEFT`}
                    </span>
                  </div>

                  <div className="proof-row proof-row--fault">
                    <span className="proof-label">Fault</span>
                    <span className="proof-val">
                      <span className="text-muted">
                        {recovery.before.fault}
                      </span>
                      <span className="proof-arrow">→</span>
                      <strong className="text-emerald">
                        {recovery.after.fault}
                      </strong>
                    </span>
                    <span className="proof-delta proof-delta--cyan">
                      /dev/qnxlens
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Structured Diagnosis Report */}
        {diagnosis ? (
          <section className="copilot-section diag-report">
            <div className="diag-header">
              <div className="diag-header-left">
                <span
                  className={`sev-tag sev-tag--${
                    diagnosis.severity === "healthy" ? "info" : diagnosis.severity
                  } mono`}
                >
                  {diagnosis.severity}
                </span>
                {tt.diagnosisIndex !== null && (
                  <span className="cp-frame-pill mono">
                    Frame #{tt.diagnosisIndex}
                  </span>
                )}
              </div>
              <span className="engine-tag mono">
                <Cpu size={10} />
                {diagnosis.engine === "hybrid_llm"
                  ? "Hybrid LLM"
                  : "Deterministic"}
              </span>
            </div>

            {diagFrameStale && (
              <div className="diag-stale mono">
                <span>
                  Showing {tt.diagnosisIndex !== null ? `frame #${tt.diagnosisIndex}` : "live"} —{" "}
                  {activeIndex !== undefined ? `timeline at #${activeIndex}` : "timeline live"}
                </span>
                <button
                  type="button"
                  className="diag-stale-btn"
                  onClick={() => void triggerDiagnose(question)}
                  disabled={diagnosing}
                >
                  Refresh
                </button>
              </div>
            )}

            <h3 className="diag-headline">{diagnosis.headline}</h3>

            <div className="diag-block">
              <div className="cp-sub-label">Root cause</div>
              <p className="diag-text">{diagnosis.rootCause}</p>
            </div>

            {evidenceRefs.length > 0 && (
              <div className="diag-block">
                <div className="cp-sub-label">
                  Evidence ({evidenceRefs.length})
                </div>
                <div className="ev-chip-list">
                  {evidenceRefs.map((ref, idx) => (
                    <EvidenceChip
                      key={`${ref.pid}-${ref.tid ?? "x"}-${ref.chid ?? "x"}-${idx}`}
                      item={ref}
                      onSelectPid={onSelectPid}
                    />
                  ))}
                </div>
              </div>
            )}

            <div className="diag-block diag-block--mech">
              <div className="cp-sub-label">QNX 8.0 mechanism</div>
              <p className="diag-text">{diagnosis.qnxMechanism}</p>
            </div>

            {diagnosis.evidenceChain.length > 0 && (
              <details
                className="diag-details"
                open={evidenceRefs.length === 0}
              >
                <summary className="cp-sub-label diag-details-sum">
                  Evidence trace ({diagnosis.evidenceChain.length})
                </summary>
                <ul className="evidence-list mono">
                  {diagnosis.evidenceChain.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </details>
            )}

            {/* Actionable Fix Patches (with highlighted C fallback) */}
            {(fixPatches.length > 0 || diagnosis.recommendedFixC) && (
              <div className="diag-block">
                <div className="cp-sub-label">
                  <Wrench size={11} />
                  <span>
                    {fixPatches.length > 0
                      ? `Fix (${fixPatches.length} ${fixPatches.length === 1 ? "patch" : "patches"})`
                      : "Fix"}
                  </span>
                </div>

                {fixPatches.length > 0 ? (
                  <div className="patch-stack">
                    {fixPatches.map((patch) => (
                      <div key={patch.id} className="patch-card">
                        <div className="patch-card-title">{patch.title}</div>
                        <p className="patch-card-rationale">{patch.rationale}</p>
                        <DiffViewer
                          diff={patch.unifiedDiff}
                          file={patch.file}
                          title={patch.title}
                          qnxApis={patch.qnxApis}
                        />
                      </div>
                    ))}
                  </div>
                ) : (
                  <CCodeBlock code={diagnosis.recommendedFixC} />
                )}
              </div>
            )}

            {diagnosis.verificationSteps.length > 0 && (
              <div className="diag-block">
                <div className="cp-sub-label">Verification</div>
                <ol className="verify-steps">
                  {diagnosis.verificationSteps.map((step, i) => (
                    <li key={i}>{step}</li>
                  ))}
                </ol>
              </div>
            )}

            <IncidentReportPanel
              diagnosisKey={`${diagnosis.generatedAt}:${activeIndex ?? "live"}`}
              historyIndex={activeIndex}
              question={lastQuestion}
            />
          </section>
        ) : (
          <div className="diag-placeholder">
            <Sparkles size={16} className="text-cyan" />
            <div className="diag-placeholder-title">No diagnosis yet</div>
            <div className="diag-placeholder-sub mono">
              Run Diagnose for root cause, diffs, and Markdown report.
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

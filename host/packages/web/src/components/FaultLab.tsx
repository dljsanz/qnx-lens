import type { FaultScenario, RigMetrics } from "@qnx-lens/shared";
import {
  AlertTriangle,
  Cpu,
  GitCommitHorizontal,
  Loader2,
  ShieldCheck,
  Timer,
  Zap
} from "lucide-react";

interface FaultLabProps {
  rigMetrics: RigMetrics | undefined;
  mode: "live" | "mock" | "replay";
  busyAction: string | null;
  onInjectFault: (scenario: FaultScenario, delayMs?: number) => Promise<void>;
  onCaptureTrace: () => Promise<void>;
}

interface ScenarioConfig {
  id: FaultScenario;
  label: string;
  hint: string;
  tone: "emerald" | "amber" | "crimson" | "cyan";
  icon: typeof ShieldCheck;
  delayMs?: number;
}

const SCENARIOS: ScenarioConfig[] = [
  {
    id: "none",
    label: "Normal + PI",
    hint: "Clear active fault and run healthy 50 Hz loop with Priority Inheritance",
    tone: "emerald",
    icon: ShieldCheck
  },
  {
    id: "stall_reply",
    label: "ResMgr stall",
    hint: "Delay MsgReplyv() in /dev/lidar",
    tone: "amber",
    icon: Timer,
    delayMs: 35
  },
  {
    id: "ipc_deadlock",
    label: "IPC deadlock",
    hint: "Trigger lidar_resmgr ↔ planner_node REPLY cycle",
    tone: "crimson",
    icon: GitCommitHorizontal
  },
  {
    id: "prio_inversion",
    label: "Prio inversion",
    hint: "Hold PTHREAD_PRIO_NONE mutex under CPU contention",
    tone: "amber",
    icon: AlertTriangle
  },
  {
    id: "cpu_hog",
    label: "CPU hog (APS)",
    hint: "Saturate Infotainment partition budget",
    tone: "cyan",
    icon: Cpu
  }
];

const FAULT_LABELS: Record<FaultScenario, string> = {
  none: "Nominal",
  stall_reply: "stall_reply · /dev/lidar",
  ipc_deadlock: "ipc_deadlock · cycle",
  prio_inversion: "prio_inversion · mutex",
  cpu_hog: "cpu_hog · APS cap"
};

export function FaultLab({
  rigMetrics,
  mode,
  busyAction,
  onInjectFault,
  onCaptureTrace
}: FaultLabProps) {
  const activeFault: FaultScenario = rigMetrics?.active_fault ?? "none";
  const resmgrDevice = rigMetrics?.resmgr_device ?? "/dev/qnxlens";
  const isReplay = mode === "replay";
  const capturingTrace = busyAction === "trace";

  const bannerTone =
    activeFault === "none"
      ? "healthy"
      : activeFault === "ipc_deadlock"
        ? "critical"
        : "warning";

  return (
    <section className="panel fault-lab">
      <div className="panel-header">
        <div className="panel-title-group">
          <h2 className="panel-title">Fault injection</h2>
          <span className="code-chip mono" title="QNX Resource Manager control device">
            {resmgrDevice}
          </span>
        </div>

        <div className="panel-actions">
          <span className={`fault-banner fault-banner--${bannerTone}`}>
            <span className="fault-banner-dot" />
            <span className="mono">{FAULT_LABELS[activeFault]}</span>
          </span>
          {isReplay && <span className="pill pill--muted mono">Read-only</span>}
        </div>
      </div>

      <div className="fault-controls">
        <div className="fault-buttons" role="group" aria-label="Fault scenarios">
          {SCENARIOS.map((sc) => {
            const Icon = sc.icon;
            const isActive = activeFault === sc.id;
            const isLoading = busyAction === `fault:${sc.id}`;
            return (
              <button
                key={sc.id}
                type="button"
                className={`fault-btn fault-btn--${sc.tone} ${isActive ? "is-active" : ""}`}
                onClick={() => void onInjectFault(sc.id, sc.delayMs)}
                disabled={isReplay || busyAction !== null}
                title={isReplay ? "Switch to Live or Mock to inject faults" : sc.hint}
              >
                {isLoading ? (
                  <Loader2 size={13} className="spin fault-btn-icon" />
                ) : (
                  <Icon size={13} className="fault-btn-icon" />
                )}
                <span className="fault-btn-label">{sc.label}</span>
                <span className={`fault-led ${isActive ? "is-lit" : ""}`} />
              </button>
            );
          })}
        </div>

        <button
          type="button"
          className="btn-trace"
          onClick={() => void onCaptureTrace()}
          disabled={isReplay || busyAction !== null}
          title="Capture 1s QNX tracelogger kernel burst"
        >
          {capturingTrace ? (
            <Loader2 size={13} className="spin" />
          ) : (
            <Zap size={13} />
          )}
          <span>Capture 1s trace</span>
        </button>
      </div>
    </section>
  );
}

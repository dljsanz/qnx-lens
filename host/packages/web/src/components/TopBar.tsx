import type { EnrichedTelemetry } from "@qnx-lens/shared";
import {
  Circle,
  Loader2,
  Moon,
  Radio,
  SlidersHorizontal,
  Square,
  Sun
} from "lucide-react";
import type { WsStatus } from "../hooks/useTelemetry";

export type ThemeMode = "dark" | "light";

interface TopBarProps {
  telemetry: EnrichedTelemetry | null;
  wsStatus: WsStatus;
  busyAction: string | null;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onOpenConnectionModal: () => void;
  onToggleRecording: () => Promise<void>;
}

export function TopBar({
  telemetry,
  wsStatus,
  busyAction,
  theme,
  onToggleTheme,
  onOpenConnectionModal,
  onToggleRecording
}: TopBarProps) {
  const conn = telemetry?.connection;
  const host = telemetry?.snapshot.host;
  const seq = telemetry?.snapshot.seq;

  const isOnline = Boolean(conn?.connected) && wsStatus !== "offline";
  const mode = conn?.mode ?? "mock";

  let badgeLabel = "Connecting";
  let badgeTone: "emerald" | "cyan" | "amber" | "crimson" = "amber";
  if (!telemetry && (wsStatus === "offline" || wsStatus === "reconnecting")) {
    badgeLabel = "Offline";
    badgeTone = "crimson";
  } else if (mode === "live") {
    badgeLabel = isOnline ? "Live QNX 8.0" : "Live · waiting";
    badgeTone = isOnline ? "emerald" : "crimson";
  } else if (mode === "replay") {
    badgeLabel = "Replay";
    badgeTone = "amber";
  } else if (mode === "mock") {
    badgeLabel = isOnline ? "Mock sim" : "Mock · waiting";
    badgeTone = isOnline ? "cyan" : "amber";
  }

  const recording = Boolean(conn?.recording);
  const recordedFrames = conn?.recordedFrames ?? 0;
  const modeLabel = mode === "live" ? "Live" : mode === "replay" ? "Replay" : "Mock";

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand">
          <div className="brand-emblem" aria-hidden="true">
            <svg viewBox="0 0 32 32" width="22" height="22">
              <polygon
                points="16,2.5 28,9.5 28,22.5 16,29.5 4,22.5 4,9.5"
                fill="var(--cyan-soft)"
                stroke="var(--cyan)"
                strokeWidth="1.8"
              />
              <circle cx="16" cy="16" r="3.4" fill="var(--cyan)" />
            </svg>
          </div>
          <div className="brand-title">
            <span>QNX-Lens</span>
            <span className="brand-tag mono">8.0</span>
          </div>
        </div>

        <button
          type="button"
          className={`conn-badge conn-badge--${badgeTone} conn-badge--btn`}
          onClick={onOpenConnectionModal}
          title="Configure QNX target, replay, or simulator"
        >
          <span className="conn-dot" />
          <span className="mono">{badgeLabel}</span>
          {mode === "replay" && conn?.replayFile && (
            <span className="conn-sub mono" title={conn.replayFile}>
              {conn.replayFile.replace(/\.qnxlens\.ndjson$/, "")}
            </span>
          )}
          {mode === "live" && conn?.targetAddr && (
            <span className="conn-sub mono">{conn.targetAddr}</span>
          )}
        </button>

        <div className="sys-meta-strip mono">
          {host ? (
            <>
              <span className="sys-meta-item" title="Target architecture and QNX version">
                {host.arch} · {host.qnx_ver}
              </span>
              <span className="sys-meta-sep" aria-hidden="true">
                /
              </span>
              <span className="sys-meta-item" title="Microkernel binary and CPU cores">
                {host.kernel} · {host.cpus}C
              </span>
              <span className="sys-meta-sep" aria-hidden="true">
                /
              </span>
              <span
                className={`sys-meta-item ${
                  host.procfs_scope === "full" ? "" : "sys-meta-item--amber"
                }`}
                title="QNX 8.0 --secure-procfs scope"
              >
                procfs:{host.procfs_scope}
              </span>
              <span className="sys-meta-sep" aria-hidden="true">
                /
              </span>
              <span
                className={`sys-meta-item ${
                  host.aps_enabled ? "sys-meta-item--cyan" : "sys-meta-item--muted"
                }`}
                title="Adaptive Partitioning Scheduler"
              >
                {host.aps_enabled ? "APS on" : "POSIX RT"}
              </span>
              {seq !== undefined && (
                <>
                  <span className="sys-meta-sep" aria-hidden="true">
                    /
                  </span>
                  <span
                    className="sys-meta-item sys-meta-item--muted"
                    title="Snapshot sequence"
                  >
                    #{seq}
                  </span>
                </>
              )}
            </>
          ) : (
            <span className="sys-meta-item sys-meta-item--muted">
              <Loader2 size={11} className="spin" />
              {wsStatus === "offline"
                ? "Bridge offline — retrying"
                : "Connecting to :4173"}
            </span>
          )}
        </div>
      </div>

      <div className="topbar-right">
        <button
          type="button"
          className="btn-theme"
          onClick={onToggleTheme}
          aria-label="Toggle light/dark theme"
          title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        >
          {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
        </button>

        <button
          type="button"
          className="btn-control"
          onClick={onOpenConnectionModal}
          disabled={busyAction?.startsWith("mode:")}
          title="Switch Live QNX target, Offline Replay, or Mock simulator"
        >
          <Radio size={13} className="text-cyan" />
          <span>Mode:</span>
          <strong className="mono">{modeLabel}</strong>
          <SlidersHorizontal size={12} className="text-muted" />
        </button>

        <button
          type="button"
          className={`btn-record ${recording ? "is-recording" : ""}`}
          onClick={() => void onToggleRecording()}
          disabled={busyAction === "recording" || !telemetry}
          title={
            recording
              ? "Stop recording .qnxlens.ndjson"
              : "Record telemetry to .qnxlens.ndjson"
          }
        >
          {recording ? (
            <>
              <Square size={10} fill="currentColor" />
              <span className="mono">Rec · {recordedFrames}</span>
            </>
          ) : (
            <>
              <Circle size={10} fill="currentColor" className="rec-idle-dot" />
              <span>Record</span>
            </>
          )}
        </button>
      </div>
    </header>
  );
}

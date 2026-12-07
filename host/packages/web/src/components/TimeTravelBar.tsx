import { useRef } from "react";
import type {
  EnrichedTelemetry,
  HistoryFrameSummary,
  PlaybackState
} from "@qnx-lens/shared";
import {
  Download,
  History,
  Loader2,
  Pause,
  Play,
  Radio,
  Upload
} from "lucide-react";

interface TimeTravelBarProps {
  frames: HistoryFrameSummary[];
  playback: PlaybackState | null;
  displayTelemetry: EnrichedTelemetry | null;
  isPaused: boolean;
  scrubIndex: number | null;
  busyAction: string | null;
  onPause: () => Promise<void>;
  onResume: () => Promise<void>;
  onSeek: (index: number) => Promise<void>;
  onUploadFile: (filename: string, content: string) => Promise<unknown>;
  onExportPerfetto: () => Promise<void>;
}

function formatUsCompact(us: number): string {
  if (us >= 10000) return `${(us / 1000).toFixed(1)} ms`;
  return `${Math.round(us).toLocaleString()} μs`;
}

export function TimeTravelBar({
  frames,
  playback,
  displayTelemetry,
  isPaused,
  scrubIndex,
  busyAction,
  onPause,
  onResume,
  onSeek,
  onUploadFile,
  onExportPerfetto
}: TimeTravelBarProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const totalFrames = frames.length;
  const maxIdx = Math.max(0, totalFrames - 1);
  const currentIdx = isPaused
    ? Math.min(scrubIndex ?? maxIdx, maxIdx)
    : playback && totalFrames > 0
      ? Math.min(playback.cursor, maxIdx)
      : maxIdx;

  const activeSummary = totalFrames > 0 ? frames[currentIdx] : null;
  const displaySeq =
    displayTelemetry?.snapshot.seq ?? activeSummary?.seq ?? null;
  const displayFault =
    displayTelemetry?.snapshot.rig_metrics.active_fault ??
    activeSummary?.fault ??
    "none";
  const displayP99 =
    displayTelemetry?.snapshot.rig_metrics.brake_p99_us ??
    activeSummary?.brakeP99Us ??
    0;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === "string" ? reader.result : "";
      if (content) {
        void onUploadFile(file.name, content);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const exporting = busyAction === "export-perfetto";
  const uploading = busyAction === "upload";

  return (
    <div className="timetravel-bar" aria-label="Telemetry timeline">
      <div className="tt-left">
        <button
          type="button"
          className={`tt-play-btn ${isPaused ? "is-paused" : ""}`}
          onClick={() => void (isPaused ? onResume() : onPause())}
          disabled={totalFrames === 0}
          title={isPaused ? "Resume stream" : "Pause stream"}
        >
          {isPaused ? <Play size={11} fill="currentColor" /> : <Pause size={11} />}
          <span>{isPaused ? "Resume" : "Pause"}</span>
        </button>

        <button
          type="button"
          className={`tt-live-btn mono ${isPaused ? "is-return" : "is-live"}`}
          onClick={() => void onResume()}
          disabled={!isPaused}
          title={isPaused ? "Jump to latest frame" : "Following live stream"}
        >
          <Radio size={11} />
          <span>{isPaused ? "Jump live" : "Live"}</span>
        </button>

        <div className="tt-readout mono">
          <History size={11} className="text-muted" />
          <span>
            {totalFrames > 0 ? `${currentIdx + 1}/${totalFrames}` : "0/0"}
          </span>
          {displaySeq !== null && (
            <>
              <span className="text-muted">·</span>
              <span className="text-secondary">#{displaySeq}</span>
            </>
          )}
          {displayFault !== "none" && (
            <>
              <span className="text-muted">·</span>
              <span
                className={
                  displayFault === "ipc_deadlock" ? "text-crimson" : "text-amber"
                }
              >
                {displayFault}
              </span>
            </>
          )}
          <span className="text-muted">·</span>
          <span
            className={
              displayP99 >= 20000
                ? "text-crimson"
                : displayP99 >= 2000
                  ? "text-amber"
                  : "text-secondary"
            }
          >
            p99 {formatUsCompact(displayP99)}
          </span>
        </div>
      </div>

      <div className="tt-scrubber-wrap">
        <input
          type="range"
          className="tt-range"
          min={0}
          max={maxIdx}
          step={1}
          value={currentIdx}
          disabled={totalFrames <= 1}
          onChange={(e) => void onSeek(Number(e.target.value))}
          aria-label="Scrub telemetry history"
        />
        <div
          className="tt-heat-strip"
          aria-hidden="true"
          title="Red: deadlock · Amber: warning · Cyan: PI active · Green: nominal"
        >
          {frames.map((f) => {
            const tone =
              f.deadlockCount > 0
                ? "crimson"
                : f.anomalyCount > 0 || f.fault !== "none"
                  ? "amber"
                  : f.piCount > 0
                    ? "cyan"
                    : "emerald";
            const active = f.index === currentIdx;
            return (
              <span
                key={f.index}
                className={`tt-heat-tick tt-heat-tick--${tone} ${
                  active ? "is-current" : ""
                }`}
                onClick={() => void onSeek(f.index)}
              />
            );
          })}
        </div>
      </div>

      <div className="tt-right">
        <input
          ref={fileInputRef}
          type="file"
          accept=".ndjson,.json,.txt"
          style={{ display: "none" }}
          onChange={handleFileChange}
        />
        <button
          type="button"
          className="tt-action-btn"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
          title="Import .qnxlens.ndjson (or drop file anywhere)"
        >
          {uploading ? (
            <Loader2 size={12} className="spin" />
          ) : (
            <Upload size={12} />
          )}
          <span>Import</span>
        </button>

        <button
          type="button"
          className="tt-action-btn tt-action-btn--cyan"
          onClick={() => void onExportPerfetto()}
          disabled={exporting || totalFrames === 0}
          title="Export Perfetto / Chrome Trace JSON (open at ui.perfetto.dev)"
        >
          {exporting ? (
            <Loader2 size={12} className="spin" />
          ) : (
            <Download size={12} />
          )}
          <span>Perfetto</span>
        </button>
      </div>
    </div>
  );
}

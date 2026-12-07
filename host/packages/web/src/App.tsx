import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Upload,
  X
} from "lucide-react";
import { useTelemetry } from "./hooks/useTelemetry";
import { TopBar, type ThemeMode } from "./components/TopBar";
import { TimeTravelBar } from "./components/TimeTravelBar";
import { IpcGraph, type GraphStatus } from "./components/IpcGraph";
import { ApsAndJitter } from "./components/ApsAndJitter";
import { FaultLab } from "./components/FaultLab";
import { ThreadMatrix, type MatrixTab } from "./components/ThreadMatrix";
import { CopilotDrawer } from "./components/CopilotDrawer";
import { ProcessInspectorDrawer } from "./components/ProcessInspectorDrawer";
import { ConnectionModal } from "./components/ConnectionModal";

const FIRST_RUN_KEY = "qnxlens_first_run_hint_v1";
const THEME_KEY = "qnxlens_theme_v1";

function loadInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore storage restrictions
  }
  return "dark";
}

function shouldShowFirstRunHint(): boolean {
  try {
    return window.localStorage.getItem(FIRST_RUN_KEY) !== "1";
  } catch {
    return false;
  }
}

export function App() {
  const {
    telemetry,
    wsStatus,
    recordings,
    diagnosis,
    diagnosing,
    busyAction,
    actionError,
    actionNotice,
    recovery,
    historyFrames,
    playback,
    isPaused,
    scrubIndex,
    pausePlayback,
    resumePlayback,
    seekFrame,
    uploadRecording,
    probeTarget,
    exportPerfetto,
    injectFault,
    captureTrace,
    runDiagnose,
    switchMode,
    toggleRecording,
    clearFaultAndVerify,
    dismissError,
    dismissNotice,
    refreshState
  } = useTelemetry();

  const [selectedPid, setSelectedPid] = useState<number | null>(null);
  const [inspectedPid, setInspectedPid] = useState<number | null>(null);
  const [connModalOpen, setConnModalOpen] = useState(false);
  const [matrixTab, setMatrixTab] = useState<MatrixTab>("threads");
  const [dragActive, setDragActive] = useState(false);
  const [showFirstRunHint, setShowFirstRunHint] = useState(shouldShowFirstRunHint);
  const [theme, setTheme] = useState<ThemeMode>(loadInitialTheme);

  const dragDepthRef = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Ignore storage restrictions
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "dark" ? "light" : "dark"));
  }, []);

  const dismissFirstRunHint = useCallback(() => {
    setShowFirstRunHint(false);
    try {
      window.localStorage.setItem(FIRST_RUN_KEY, "1");
    } catch {
      // Ignore storage restrictions
    }
  }, []);

  // Auto-dismiss first-run hint after 3 seconds and persist in localStorage
  useEffect(() => {
    if (!showFirstRunHint) return;
    try {
      window.localStorage.setItem(FIRST_RUN_KEY, "1");
    } catch {
      // Ignore storage restrictions
    }
    const timer = window.setTimeout(() => setShowFirstRunHint(false), 3000);
    return () => window.clearTimeout(timer);
  }, [showFirstRunHint]);

  // Window-level drag-and-drop for .qnxlens.ndjson files
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };

    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setDragActive(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);

      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const content = typeof reader.result === "string" ? reader.result : "";
        if (content) {
          void uploadRecording(file.name, content);
        }
      };
      reader.readAsText(file);
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [uploadRecording]);

  const handleCaptureTrace = useCallback(async () => {
    const trace = await captureTrace(1000);
    if (trace) {
      setMatrixTab("trace");
    }
  }, [captureTrace]);

  const handleInspectPid = useCallback((pid: number) => {
    setSelectedPid(pid);
    setInspectedPid(pid);
  }, []);

  const snapshot = telemetry?.snapshot;
  const graph = telemetry?.graph;
  const mode = telemetry?.connection.mode ?? "mock";
  const isBridgeOffline = wsStatus === "offline" || wsStatus === "reconnecting";
  const graphStatus: GraphStatus = !telemetry
    ? isBridgeOffline
      ? "offline"
      : "waiting"
    : "ready";

  return (
    <div className="cockpit-shell">
      <TopBar
        telemetry={telemetry}
        wsStatus={wsStatus}
        busyAction={busyAction}
        theme={theme}
        onToggleTheme={toggleTheme}
        onOpenConnectionModal={() => setConnModalOpen(true)}
        onToggleRecording={toggleRecording}
      />

      <TimeTravelBar
        frames={historyFrames}
        playback={playback}
        displayTelemetry={telemetry}
        isPaused={isPaused}
        scrubIndex={scrubIndex}
        busyAction={busyAction}
        onPause={pausePlayback}
        onResume={resumePlayback}
        onSeek={seekFrame}
        onUploadFile={uploadRecording}
        onExportPerfetto={exportPerfetto}
      />

      {isBridgeOffline && (
        <div className="offline-strip" role="status">
          <div className="error-strip-msg">
            <Loader2 size={13} className="spin text-amber" />
            <span className="mono">
              Bridge offline — retrying connection on :4173
            </span>
          </div>
          <button
            type="button"
            className="btn-retry mono"
            onClick={() => void refreshState()}
          >
            <RefreshCw size={11} />
            <span>Retry</span>
          </button>
        </div>
      )}

      {showFirstRunHint && !isBridgeOffline && (
        <div className="first-run-hint" role="status">
          <span className="first-run-text">
            Use <strong>Mode</strong> to switch targets (Live QNX / Replay / Mock) and the{" "}
            <strong>timeline</strong> to scrub frames or export Perfetto.
          </span>
          <button
            type="button"
            className="error-dismiss"
            onClick={dismissFirstRunHint}
            aria-label="Dismiss hint"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {actionError && (
        <div className="error-strip" role="alert">
          <div className="error-strip-msg">
            <AlertCircle size={14} />
            <span className="mono">{actionError}</span>
          </div>
          <button
            type="button"
            className="error-dismiss"
            onClick={dismissError}
            aria-label="Dismiss error"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {actionNotice && !actionError && (
        <div className="notice-strip" role="status">
          <div className="error-strip-msg">
            <CheckCircle2 size={14} className="text-cyan" />
            <span className="mono">{actionNotice}</span>
          </div>
          <button
            type="button"
            className="error-dismiss"
            onClick={dismissNotice}
            aria-label="Dismiss notice"
          >
            <X size={14} />
          </button>
        </div>
      )}

      <main className="cockpit-body">
        <div className="workspace-main">
          <div className="upper-grid">
            <IpcGraph
              nodes={graph?.nodes ?? []}
              edges={graph?.edges ?? []}
              deadlocks={graph?.deadlocks ?? []}
              piEvents={telemetry?.piEvents ?? []}
              selectedPid={selectedPid}
              onSelectPid={setSelectedPid}
              onInspectPid={handleInspectPid}
              status={graphStatus}
            />

            <ApsAndJitter
              rigMetrics={snapshot?.rig_metrics}
              jitterHistory={telemetry?.jitterHistory ?? []}
              apsEnabled={snapshot?.host.aps_enabled ?? false}
              apsPartitions={snapshot?.aps ?? []}
              nodes={graph?.nodes ?? []}
            />
          </div>

          <FaultLab
            rigMetrics={snapshot?.rig_metrics}
            mode={mode}
            busyAction={busyAction}
            onInjectFault={injectFault}
            onCaptureTrace={handleCaptureTrace}
          />

          <ThreadMatrix
            processes={snapshot?.processes ?? []}
            latestTrace={telemetry?.latestTrace ?? null}
            selectedPid={selectedPid}
            onSelectPid={setSelectedPid}
            onInspectPid={handleInspectPid}
            activeTab={matrixTab}
            onTabChange={setMatrixTab}
            busyAction={busyAction}
            onCaptureTrace={handleCaptureTrace}
          />
        </div>

        <CopilotDrawer
          anomalies={telemetry?.anomalies ?? []}
          piEvents={telemetry?.piEvents ?? []}
          activeFault={snapshot?.rig_metrics.active_fault ?? "none"}
          mode={mode}
          diagnosis={diagnosis}
          diagnosing={diagnosing}
          busyAction={busyAction}
          recovery={recovery}
          onDiagnose={runDiagnose}
          onClearAndVerify={clearFaultAndVerify}
          onSelectPid={(pid) => {
            setSelectedPid(pid);
            if (pid !== null) setInspectedPid(pid);
            setMatrixTab("threads");
          }}
        />
      </main>

      <ProcessInspectorDrawer
        pid={inspectedPid}
        telemetry={telemetry}
        isPaused={isPaused}
        busyAction={busyAction}
        diagnosing={diagnosing}
        onClose={() => setInspectedPid(null)}
        onSelectPid={handleInspectPid}
        onCaptureTrace={handleCaptureTrace}
        onDiagnose={runDiagnose}
      />

      <ConnectionModal
        open={connModalOpen}
        telemetry={telemetry}
        recordings={recordings}
        busyAction={busyAction}
        onClose={() => setConnModalOpen(false)}
        onSwitchMode={switchMode}
        onProbeTarget={probeTarget}
        onUploadRecording={uploadRecording}
      />

      {dragActive && (
        <div className="drop-overlay" aria-live="polite">
          <div className="drop-overlay-card">
            <Upload size={26} className="text-cyan" />
            <div className="drop-overlay-title">
              Drop <code>.qnxlens.ndjson</code> file to load replay
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

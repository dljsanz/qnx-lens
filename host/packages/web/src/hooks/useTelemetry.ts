import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DiagnosisResult,
  EnrichedTelemetry,
  FaultScenario,
  HistoryFrameSummary,
  PlaybackState,
  TargetProbeResult,
  TraceSummaryMessage
} from "@qnx-lens/shared";
import { fetchJson } from "../lib/api";
import { setTimeTravelState } from "../lib/timeTravelStore";

export type WsStatus = "connecting" | "open" | "reconnecting" | "offline";

export interface ModeSwitchRequest {
  mode: "live" | "mock" | "replay";
  targetHost?: string;
  targetPort?: number;
  replayFile?: string;
}

export interface RecoverySnapshot {
  fault: FaultScenario;
  brakeP99Us: number;
  brakeLastUs: number;
  deadlocks: number;
  anomalies: number;
}

export interface RecoveryDelta {
  p99ReductionPct: number;
  lastReductionPct: number;
  deadlocksResolved: number;
  anomaliesResolved: number;
}

export interface RecoveryVerification {
  status: "verifying" | "verified" | "partial" | "error";
  before: RecoverySnapshot;
  after: RecoverySnapshot;
  delta: RecoveryDelta;
  beforeLatencyUs: number;
  afterLatencyUs: number;
  beforeFault: FaultScenario;
  anomaliesRemaining: number;
  elapsedMs: number;
  message: string;
}

export interface UploadRecordingResult {
  ok: boolean;
  file: string;
  frames: number;
  traces: number;
  skippedLines: number;
}

interface HistoryListResponse {
  frames?: HistoryFrameSummary[];
  totalFrames?: number;
  playback?: PlaybackState;
}

function snapshotRecoveryMetrics(
  t: EnrichedTelemetry | null
): RecoverySnapshot {
  return {
    fault: t?.snapshot.rig_metrics.active_fault ?? "none",
    brakeP99Us: t?.snapshot.rig_metrics.brake_p99_us ?? 0,
    brakeLastUs: t?.snapshot.rig_metrics.brake_last_latency_us ?? 0,
    deadlocks: t?.graph.deadlocks.length ?? 0,
    anomalies: t?.anomalies.length ?? 0
  };
}

function computeRecoveryDelta(
  before: RecoverySnapshot,
  after: RecoverySnapshot
): RecoveryDelta {
  const pct = (b: number, a: number) => {
    if (b <= 0) return 0;
    return Math.round(((b - a) / b) * 1000) / 10;
  };
  return {
    p99ReductionPct: pct(before.brakeP99Us, after.brakeP99Us),
    lastReductionPct: pct(before.brakeLastUs, after.brakeLastUs),
    deadlocksResolved: Math.max(0, before.deadlocks - after.deadlocks),
    anomaliesResolved: Math.max(0, before.anomalies - after.anomalies)
  };
}

function isEnrichedTelemetry(value: unknown): value is EnrichedTelemetry {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.snapshot === "object" &&
    v.snapshot !== null &&
    typeof v.connection === "object" &&
    v.connection !== null &&
    typeof v.graph === "object" &&
    v.graph !== null
  );
}

export function useTelemetry() {
  const [liveTelemetry, setLiveTelemetry] = useState<EnrichedTelemetry | null>(null);
  const [wsStatus, setWsStatus] = useState<WsStatus>("connecting");
  const [lastFrameAt, setLastFrameAt] = useState<number | null>(null);
  const [recordings, setRecordings] = useState<string[]>([]);
  const [diagnosis, setDiagnosis] = useState<DiagnosisResult | null>(null);
  const [diagnosing, setDiagnosing] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<RecoveryVerification | null>(null);

  // Stage 4A: Time-Travel Scrubber state
  const [historyFrames, setHistoryFrames] = useState<HistoryFrameSummary[]>([]);
  const [playback, setPlayback] = useState<PlaybackState | null>(null);
  const [isPaused, setIsPaused] = useState(false);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const [scrubbedTelemetry, setScrubbedTelemetry] =
    useState<EnrichedTelemetry | null>(null);

  const liveTelemetryRef = useRef<EnrichedTelemetry | null>(null);
  liveTelemetryRef.current = liveTelemetry;

  const isPausedRef = useRef(isPaused);
  isPausedRef.current = isPaused;

  const scrubIndexRef = useRef(scrubIndex);
  scrubIndexRef.current = scrubIndex;

  // Mirror the time-travel cursor for components outside this hook's props.
  useEffect(() => {
    setTimeTravelState({ isPaused, scrubIndex });
  }, [isPaused, scrubIndex]);

  const historyInFlightRef = useRef(false);
  const seekSeqRef = useRef(0);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const historyTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const backoffRef = useRef(500);
  const unmountedRef = useRef(false);

  const showNotice = useCallback((msg: string) => {
    if (unmountedRef.current) return;
    setActionNotice(msg);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      if (!unmountedRef.current) setActionNotice(null);
    }, 4500);
  }, []);

  const applyLiveTelemetry = useCallback((next: EnrichedTelemetry) => {
    setLiveTelemetry(next);
    setLastFrameAt(Date.now());
  }, []);

  const refreshState = useCallback(async (): Promise<EnrichedTelemetry | null> => {
    try {
      const data = await fetchJson<EnrichedTelemetry>("/api/state");
      if (isEnrichedTelemetry(data) && !unmountedRef.current) {
        applyLiveTelemetry(data);
        return data;
      }
      return null;
    } catch {
      return null;
    }
  }, [applyLiveTelemetry]);

  const refreshHistory = useCallback(async () => {
    if (historyInFlightRef.current) return;
    historyInFlightRef.current = true;
    try {
      const res = await fetchJson<HistoryListResponse>("/api/history");
      if (!unmountedRef.current) {
        if (Array.isArray(res.frames)) {
          setHistoryFrames(res.frames);
        }
        if (res.playback) {
          setPlayback(res.playback);
        }
      }
    } catch {
      // Bridge may be offline or older version without /api/history
    } finally {
      historyInFlightRef.current = false;
    }
  }, []);

  const refreshRecordings = useCallback(async () => {
    try {
      const res = await fetchJson<{ files?: string[] }>("/api/recordings");
      if (!unmountedRef.current && Array.isArray(res.files)) {
        setRecordings(res.files);
      }
    } catch {
      // Non-fatal if bridge is offline
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;

    const connectWs = () => {
      if (unmountedRef.current) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${protocol}//${window.location.host}/ws`;

      try {
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (unmountedRef.current) return;
          backoffRef.current = 500;
          setWsStatus("open");
          setActionError(null);
        };

        ws.onmessage = (event) => {
          if (unmountedRef.current) return;
          try {
            const parsed = JSON.parse(String(event.data));
            if (isEnrichedTelemetry(parsed)) {
              applyLiveTelemetry(parsed);
            } else if (
              parsed &&
              typeof parsed === "object" &&
              "data" in parsed &&
              isEnrichedTelemetry((parsed as { data: unknown }).data)
            ) {
              applyLiveTelemetry((parsed as { data: EnrichedTelemetry }).data);
            }
          } catch {
            // Ignore malformed frame
          }
        };

        ws.onerror = () => {
          // Close handler manages reconnection
        };

        ws.onclose = () => {
          if (unmountedRef.current) return;
          wsRef.current = null;
          setWsStatus((prev) => (prev === "open" ? "reconnecting" : "offline"));
          const delay = backoffRef.current;
          backoffRef.current = Math.min(delay * 1.7, 4000);
          reconnectTimerRef.current = window.setTimeout(connectWs, delay);
        };
      } catch {
        setWsStatus("offline");
        reconnectTimerRef.current = window.setTimeout(connectWs, 2000);
      }
    };

    void refreshState();
    void refreshRecordings();
    void refreshHistory();
    connectWs();

    // REST fallback poll whenever WS is not open
    pollTimerRef.current = window.setInterval(() => {
      if (wsRef.current?.readyState !== WebSocket.OPEN) {
        void refreshState();
      }
    }, 1000);

    // Periodic history sync for Time-Travel scrubber
    historyTimerRef.current = window.setInterval(() => {
      void refreshHistory();
    }, 1000);

    return () => {
      unmountedRef.current = true;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      if (pollTimerRef.current !== null) {
        window.clearInterval(pollTimerRef.current);
      }
      if (historyTimerRef.current !== null) {
        window.clearInterval(historyTimerRef.current);
      }
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [applyLiveTelemetry, refreshHistory, refreshRecordings, refreshState]);

  const pausePlayback = useCallback(async () => {
    setIsPaused(true);
    setScrubbedTelemetry((prev) => prev ?? liveTelemetryRef.current);
    setScrubIndex((prev) => {
      if (prev !== null) return prev;
      if (playback && playback.totalFrames > 0) {
        return Math.min(playback.cursor, playback.totalFrames - 1);
      }
      return historyFrames.length > 0 ? historyFrames.length - 1 : 0;
    });

    if (liveTelemetryRef.current?.connection.mode === "replay") {
      try {
        const res = await fetchJson<{ ok: boolean; playback?: PlaybackState }>(
          "/api/replay/control",
          {
            method: "POST",
            body: JSON.stringify({ action: "pause" })
          }
        );
        if (res.playback && !unmountedRef.current) {
          setPlayback(res.playback);
        }
      } catch {
        // Keep local pause even if bridge endpoint unavailable
      }
    }
  }, [historyFrames.length, playback]);

  const resumePlayback = useCallback(async () => {
    seekSeqRef.current += 1;
    setIsPaused(false);
    setScrubIndex(null);
    setScrubbedTelemetry(null);

    if (liveTelemetryRef.current?.connection.mode === "replay") {
      try {
        const res = await fetchJson<{ ok: boolean; playback?: PlaybackState }>(
          "/api/replay/control",
          {
            method: "POST",
            body: JSON.stringify({ action: "resume" })
          }
        );
        if (res.playback && !unmountedRef.current) {
          setPlayback(res.playback);
        }
      } catch {
        // Non-fatal
      }
    }
    await refreshState();
    void refreshHistory();
  }, [refreshHistory, refreshState]);

  const seekFrame = useCallback(
    async (rawIndex: number) => {
      const total = historyFrames.length;
      if (total === 0) return;
      const clamped = Math.max(0, Math.min(Math.round(rawIndex), total - 1));
      const reqSeq = ++seekSeqRef.current;

      setIsPaused(true);
      setScrubIndex(clamped);

      try {
        const frame = await fetchJson<EnrichedTelemetry>(`/api/history/${clamped}`);
        if (
          !unmountedRef.current &&
          reqSeq === seekSeqRef.current &&
          isEnrichedTelemetry(frame)
        ) {
          setScrubbedTelemetry(frame);
        }
      } catch (err) {
        if (!unmountedRef.current && reqSeq === seekSeqRef.current) {
          setActionError(err instanceof Error ? err.message : String(err));
        }
      }

      if (liveTelemetryRef.current?.connection.mode === "replay") {
        try {
          const res = await fetchJson<{ ok: boolean; playback?: PlaybackState }>(
            "/api/replay/control",
            {
              method: "POST",
              body: JSON.stringify({ action: "seek", index: clamped })
            }
          );
          if (res.playback && !unmountedRef.current) {
            setPlayback(res.playback);
          }
        } catch {
          // Non-fatal
        }
      }
    },
    [historyFrames.length]
  );

  const uploadRecording = useCallback(
    async (
      filename: string,
      content: string
    ): Promise<UploadRecordingResult | null> => {
      setBusyAction("upload");
      setActionError(null);
      setRecovery(null);
      try {
        const res = await fetchJson<
          UploadRecordingResult & { playback?: PlaybackState }
        >("/api/replay/upload", {
          method: "POST",
          body: JSON.stringify({ filename, content })
        });
        if (!unmountedRef.current) {
          seekSeqRef.current += 1;
          setIsPaused(false);
          setScrubIndex(null);
          setScrubbedTelemetry(null);
          if (res.playback) setPlayback(res.playback);
          showNotice(
            `Loaded ${res.file} (${res.frames} frames${res.traces > 0 ? `, ${res.traces} trace burst` : ""})`
          );
        }
        await refreshState();
        await refreshHistory();
        await refreshRecordings();
        return res;
      } catch (err) {
        if (!unmountedRef.current) {
          setActionError(err instanceof Error ? err.message : String(err));
        }
        return null;
      } finally {
        if (!unmountedRef.current) setBusyAction(null);
      }
    },
    [refreshHistory, refreshRecordings, refreshState, showNotice]
  );

  const probeTarget = useCallback(
    async (
      host: string,
      port: number,
      timeoutMs = 2500
    ): Promise<TargetProbeResult> => {
      try {
        return await fetchJson<TargetProbeResult>("/api/target/probe", {
          method: "POST",
          body: JSON.stringify({ host, port, timeoutMs })
        });
      } catch (err) {
        return {
          ok: false,
          reachable: false,
          host,
          port,
          protocolVerified: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    },
    []
  );

  const exportPerfetto = useCallback(async () => {
    setBusyAction("export-perfetto");
    setActionError(null);
    try {
      const res = await fetch("/api/export/perfetto");
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(errText || `Export failed (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      const disp = res.headers.get("Content-Disposition") ?? "";
      const match = /filename="?([^";]+)"?/i.exec(disp);
      const filename = match?.[1] ?? `qnxlens-trace-${Date.now()}.perfetto.json`;

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showNotice(`Exported ${filename} — open at ui.perfetto.dev`);
    } catch (err) {
      if (!unmountedRef.current) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!unmountedRef.current) setBusyAction(null);
    }
  }, [showNotice]);

  const injectFault = useCallback(
    async (scenario: FaultScenario, delayMs?: number) => {
      setBusyAction(`fault:${scenario}`);
      setActionError(null);
      setRecovery(null);
      if (isPausedRef.current) {
        setIsPaused(false);
        setScrubIndex(null);
        setScrubbedTelemetry(null);
      }
      try {
        if (scenario === "none") {
          await fetchJson("/api/fault/clear", { method: "POST" });
        } else {
          await fetchJson("/api/fault", {
            method: "POST",
            body: JSON.stringify(
              delayMs !== undefined ? { scenario, delayMs } : { scenario }
            )
          });
        }
        await refreshState();
        void refreshHistory();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!unmountedRef.current) setBusyAction(null);
      }
    },
    [refreshHistory, refreshState]
  );

  const clearFault = useCallback(async () => {
    setBusyAction("fault:clear");
    setActionError(null);
    try {
      await fetchJson("/api/fault/clear", { method: "POST" });
      await refreshState();
      void refreshHistory();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!unmountedRef.current) setBusyAction(null);
    }
  }, [refreshHistory, refreshState]);

  const captureTrace = useCallback(
    async (durationMs = 1000): Promise<TraceSummaryMessage | null> => {
      setBusyAction("trace");
      setActionError(null);
      try {
        const res = await fetchJson<{ ok: boolean; trace?: TraceSummaryMessage }>(
          "/api/trace/capture",
          {
            method: "POST",
            body: JSON.stringify({ durationMs })
          }
        );
        if (res.trace && !unmountedRef.current) {
          setLiveTelemetry((prev) =>
            prev ? { ...prev, latestTrace: res.trace ?? prev.latestTrace } : prev
          );
          if (isPausedRef.current) {
            setScrubbedTelemetry((prev) =>
              prev ? { ...prev, latestTrace: res.trace ?? prev.latestTrace } : prev
            );
          }
        }
        await refreshState();
        void refreshHistory();
        return res.trace ?? null;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        if (!unmountedRef.current) setBusyAction(null);
      }
    },
    [refreshHistory, refreshState]
  );

  const runDiagnose = useCallback(async (question?: string) => {
    setDiagnosing(true);
    setActionError(null);
    // Diagnose the frame on screen: the scrubbed history frame when paused.
    const historyIndex =
      isPausedRef.current && scrubIndexRef.current !== null
        ? scrubIndexRef.current
        : undefined;
    const body: { question?: string; historyIndex?: number } = {};
    if (question && question.trim()) body.question = question.trim();
    if (historyIndex !== undefined) body.historyIndex = historyIndex;
    try {
      const result = await fetchJson<DiagnosisResult>("/api/diagnose", {
        method: "POST",
        body: JSON.stringify(body)
      });
      if (!unmountedRef.current) {
        setDiagnosis(result);
        setTimeTravelState({ diagnosisIndex: historyIndex ?? null });
      }
      return result;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      if (!unmountedRef.current) setDiagnosing(false);
    }
  }, []);

  const switchMode = useCallback(
    async (req: ModeSwitchRequest) => {
      setBusyAction(`mode:${req.mode}`);
      setActionError(null);
      setRecovery(null);
      seekSeqRef.current += 1;
      setIsPaused(false);
      setScrubIndex(null);
      setScrubbedTelemetry(null);
      try {
        await fetchJson("/api/mode", {
          method: "POST",
          body: JSON.stringify(req)
        });
        await refreshState();
        await refreshHistory();
        await refreshRecordings();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!unmountedRef.current) setBusyAction(null);
      }
    },
    [refreshHistory, refreshRecordings, refreshState]
  );

  const toggleRecording = useCallback(async () => {
    const isRecording = liveTelemetryRef.current?.connection.recording ?? false;
    setBusyAction("recording");
    setActionError(null);
    try {
      await fetchJson(isRecording ? "/api/recording/stop" : "/api/recording/start", {
        method: "POST"
      });
      await refreshState();
      await refreshRecordings();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!unmountedRef.current) setBusyAction(null);
    }
  }, [refreshRecordings, refreshState]);

  const clearFaultAndVerify = useCallback(async () => {
    if (isPausedRef.current) {
      setIsPaused(false);
      setScrubIndex(null);
      setScrubbedTelemetry(null);
    }
    const beforeSnap = liveTelemetryRef.current ?? (await refreshState());
    const before = snapshotRecoveryMetrics(beforeSnap);
    const startTs = performance.now();

    setBusyAction("verify");
    setActionError(null);
    setRecovery({
      status: "verifying",
      before,
      after: before,
      delta: computeRecoveryDelta(before, before),
      beforeLatencyUs: before.brakeLastUs,
      afterLatencyUs: before.brakeLastUs,
      beforeFault: before.fault,
      anomaliesRemaining: before.anomalies,
      elapsedMs: 0,
      message:
        "Writing fault=none to /dev/qnxlens and verifying 50Hz brake loop recovery..."
    });

    try {
      await fetchJson("/api/fault/clear", { method: "POST" });

      let latest: EnrichedTelemetry | null = null;
      const maxAttempts = 16;
      for (let i = 0; i < maxAttempts; i++) {
        await new Promise((r) => window.setTimeout(r, 220));
        latest = await refreshState();
        if (!latest || unmountedRef.current) continue;

        const after = snapshotRecoveryMetrics(latest);
        const criticalCount = latest.anomalies.filter(
          (a) => a.severity === "critical"
        ).length;
        const elapsedMs = Math.round(performance.now() - startTs);
        const p99Settled = after.brakeP99Us < 2000 || i >= 5;

        if (
          after.fault === "none" &&
          after.deadlocks === 0 &&
          criticalCount === 0 &&
          after.brakeLastUs < 1000 &&
          p99Settled
        ) {
          setRecovery({
            status: "verified",
            before,
            after,
            delta: computeRecoveryDelta(before, after),
            beforeLatencyUs: before.brakeLastUs,
            afterLatencyUs: after.brakeLastUs,
            beforeFault: before.fault,
            anomaliesRemaining: after.anomalies,
            elapsedMs,
            message: `Brake loop recovered below 1,000μs (${Math.round(after.brakeLastUs)}μs) with 0 deadlocks & ${after.anomalies} anomalies.`
          });
          void refreshHistory();
          return;
        }
      }

      const after = snapshotRecoveryMetrics(latest ?? beforeSnap);
      const elapsedMs = Math.round(performance.now() - startTs);

      if (!unmountedRef.current) {
        const passed =
          after.fault === "none" &&
          after.deadlocks === 0 &&
          after.brakeLastUs < 2000 &&
          after.anomalies === 0;
        setRecovery({
          status: passed ? "verified" : "partial",
          before,
          after,
          delta: computeRecoveryDelta(before, after),
          beforeLatencyUs: before.brakeLastUs,
          afterLatencyUs: after.brakeLastUs,
          beforeFault: before.fault,
          anomaliesRemaining: after.anomalies,
          elapsedMs,
          message: passed
            ? `Fault cleared; brake latency verified at ${Math.round(after.brakeLastUs)}μs.`
            : `Fault cleared, awaiting settle (current ${Math.round(after.brakeLastUs)}μs, ${after.anomalies} anomalies).`
        });
        void refreshHistory();
      }
    } catch (err) {
      if (!unmountedRef.current) {
        const msg = err instanceof Error ? err.message : String(err);
        setActionError(msg);
        setRecovery({
          status: "error",
          before,
          after: before,
          delta: computeRecoveryDelta(before, before),
          beforeLatencyUs: before.brakeLastUs,
          afterLatencyUs: before.brakeLastUs,
          beforeFault: before.fault,
          anomaliesRemaining: before.anomalies,
          elapsedMs: Math.round(performance.now() - startTs),
          message: `Verification failed: ${msg}`
        });
      }
    } finally {
      if (!unmountedRef.current) setBusyAction(null);
    }
  }, [refreshHistory, refreshState]);

  const dismissError = useCallback(() => setActionError(null), []);
  const dismissNotice = useCallback(() => setActionNotice(null), []);
  const clearRecovery = useCallback(() => setRecovery(null), []);

  const displayTelemetry =
    isPaused && scrubbedTelemetry ? scrubbedTelemetry : liveTelemetry;

  return {
    telemetry: displayTelemetry,
    displayTelemetry,
    liveTelemetry,
    wsStatus,
    lastFrameAt,
    recordings,
    diagnosis,
    diagnosing,
    busyAction,
    actionError,
    actionNotice,
    recovery,
    // Stage 4A Time-Travel & Replay state
    historyFrames,
    playback,
    isPaused,
    scrubIndex,
    scrubbedTelemetry,
    // Actions
    pausePlayback,
    resumePlayback,
    seekFrame,
    uploadRecording,
    probeTarget,
    exportPerfetto,
    injectFault,
    clearFault,
    captureTrace,
    runDiagnose,
    switchMode,
    toggleRecording,
    clearFaultAndVerify,
    dismissError,
    dismissNotice,
    clearRecovery,
    refreshState
  };
}

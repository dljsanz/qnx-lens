import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express, { Express, Request, Response } from "express";
import { WebSocket, WebSocketServer } from "ws";
import {
  EnrichedTelemetry,
  FaultScenario,
  FaultScenarioSchema,
  HistoryFrameSummary,
  HostCommand,
  PlaybackState,
  ProcessConnectionItem,
  ProcessDetailResponse,
  ProcessSummaryItem,
  SnapshotMessage,
  TraceSummaryMessage
} from "@qnx-lens/shared";
import {
  MockQnxAdapter,
  ReplayQnxAdapter,
  TargetAdapter,
  TargetMode,
  TcpQnxAdapter
} from "./adapters.js";
import { diagnoseTelemetry } from "./aiCopilot.js";
import { TelemetryAnalyzer } from "./graphEngine.js";
import { buildIncidentReport } from "./incidentReport.js";
import { exportToPerfettoTrace } from "./perfettoExport.js";
import {
  getRecordingsDir,
  listRecordings,
  ParsedRecording,
  parseNdjsonContent,
  readRecordingFile,
  SessionRecorder
} from "./recorder.js";
import { probeQnxTarget } from "./targetProbe.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_HISTORY_FRAMES = 300;

export interface BridgeServerOptions {
  port?: number;
  host?: string;
  mode?: TargetMode;
  targetHost?: string;
  targetPort?: number;
  replayFile?: string;
  recordingsDir?: string;
  staticDir?: string;
  intervalMs?: number;
}

export interface BridgeServerHandle {
  app: Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  port: number;
  host: string;
  getState: () => EnrichedTelemetry | null;
  close: () => Promise<void>;
}

function nextCmdId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

function toHistorySummary(frame: EnrichedTelemetry, index: number): HistoryFrameSummary {
  return {
    index,
    seq: frame.snapshot.seq,
    ts_ns: frame.snapshot.ts_ns,
    fault: frame.snapshot.rig_metrics.active_fault,
    brakeLastUs: frame.snapshot.rig_metrics.brake_last_latency_us,
    brakeP99Us: frame.snapshot.rig_metrics.brake_p99_us,
    deadlockCount: frame.graph.deadlocks.length,
    anomalyCount: frame.anomalies.length,
    piCount: frame.piEvents.length
  };
}

export async function createBridgeServer(
  options: BridgeServerOptions = {}
): Promise<BridgeServerHandle> {
  const port = options.port ?? Number(process.env.PORT ?? 4173);
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  const recordingsDir = options.recordingsDir ?? getRecordingsDir();
  const staticDir = options.staticDir ?? path.resolve(__dirname, "../../web/dist");
  const intervalMs = options.intervalMs ?? 250;

  const initialMode: TargetMode =
    options.mode ??
    (process.env.QNX_LENS_MODE === "live" ||
    process.env.QNX_LENS_MODE === "replay" ||
    process.env.QNX_LENS_MODE === "mock"
      ? process.env.QNX_LENS_MODE
      : "mock");

  let targetHost = options.targetHost ?? process.env.QNX_LENS_TARGET_HOST ?? "127.0.0.1";
  let targetPort = options.targetPort ?? Number(process.env.QNX_LENS_TARGET_PORT ?? 9876);
  let replayFile = options.replayFile ?? process.env.QNX_LENS_REPLAY_FILE;

  const startedAt = Date.now();
  const analyzer = new TelemetryAnalyzer();
  const recorder = new SessionRecorder(recordingsDir);

  let adapter: TargetAdapter | null = null;
  let latestTelemetry: EnrichedTelemetry | null = null;
  let latestTrace: TraceSummaryMessage | null = null;
  let history: EnrichedTelemetry[] = [];
  let livePaused = false;
  let liveCursor = 0;

  // Pending trace capture waiters keyed by command id
  const traceWaiters = new Map<
    string,
    { resolve: (trace: TraceSummaryMessage) => void; timer: NodeJS.Timeout }
  >();

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "25mb" }));

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  const broadcastState = (state: EnrichedTelemetry) => {
    const payload = JSON.stringify(state);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  };

  const buildConnectionMeta = () => ({
    mode: adapter?.mode ?? initialMode,
    connected: adapter?.isConnected() ?? false,
    targetAddr: adapter?.targetAddr ?? `${targetHost}:${targetPort}`,
    recording: recorder.isRecording(),
    recordedFrames: recorder.getFrameCount(),
    ...(adapter?.replayFile ? { replayFile: adapter.replayFile } : {})
  });

  const getPlaybackState = (): PlaybackState => {
    if (adapter instanceof ReplayQnxAdapter) {
      return adapter.getPlaybackState();
    }
    const totalFrames = history.length;
    const cursor =
      totalFrames === 0
        ? 0
        : livePaused
          ? Math.max(0, Math.min(totalFrames - 1, liveCursor))
          : totalFrames - 1;
    return {
      mode: adapter?.mode ?? initialMode,
      paused: livePaused,
      cursor,
      totalFrames
    };
  };

  const preAnalyzeReplayRecording = (replayAdapter: ReplayQnxAdapter) => {
    const preAnalyzer = new TelemetryAnalyzer();
    const replayTraces = replayAdapter.getTraces();
    const initialTrace = replayTraces[0] ?? null;
    latestTrace = initialTrace;
    const connMeta = {
      mode: "replay" as const,
      connected: true,
      targetAddr: replayAdapter.targetAddr,
      recording: recorder.isRecording(),
      recordedFrames: recorder.getFrameCount(),
      replayFile: replayAdapter.replayFile
    };

    history = replayAdapter.getSnapshots().map((rawSnap) => {
      const replaySnap: SnapshotMessage = {
        ...rawSnap,
        host: {
          ...rawSnap.host,
          source_mode: "replay"
        }
      };
      const analysis = preAnalyzer.ingest(replaySnap);
      return {
        snapshot: replaySnap,
        connection: connMeta,
        graph: {
          nodes: analysis.nodes,
          edges: analysis.edges,
          deadlocks: analysis.deadlocks
        },
        piEvents: analysis.piEvents,
        anomalies: analysis.anomalies,
        jitterHistory: analysis.jitterHistory,
        latestTrace: initialTrace
      };
    });

    if (history.length > 0) {
      latestTelemetry = history[0]!;
    }
  };

  const handleSnapshot = (snapshot: SnapshotMessage) => {
    if (recorder.isRecording()) {
      recorder.recordSnapshot(snapshot);
    }

    if (adapter instanceof ReplayQnxAdapter && history.length > 0) {
      const idx = Math.max(
        0,
        Math.min(history.length - 1, adapter.getPlaybackState().cursor)
      );
      const base = history[idx]!;
      const updated: EnrichedTelemetry = {
        ...base,
        snapshot,
        connection: buildConnectionMeta(),
        latestTrace
      };
      latestTelemetry = updated;
      broadcastState(updated);
      return;
    }

    const analysis = analyzer.ingest(snapshot);
    const enriched: EnrichedTelemetry = {
      snapshot,
      connection: buildConnectionMeta(),
      graph: {
        nodes: analysis.nodes,
        edges: analysis.edges,
        deadlocks: analysis.deadlocks
      },
      piEvents: analysis.piEvents,
      anomalies: analysis.anomalies,
      jitterHistory: analysis.jitterHistory,
      latestTrace
    };

    history.push(enriched);
    if (history.length > MAX_HISTORY_FRAMES) {
      history.shift();
      if (liveCursor > 0) liveCursor -= 1;
    }
    if (!livePaused) {
      liveCursor = history.length - 1;
    }

    latestTelemetry = enriched;
    broadcastState(enriched);
  };

  const handleTrace = (trace: TraceSummaryMessage) => {
    latestTrace = trace;
    if (recorder.isRecording()) {
      recorder.recordTrace(trace);
    }
    const waiter = traceWaiters.get(trace.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      traceWaiters.delete(trace.id);
      waiter.resolve(trace);
    }
    if (latestTelemetry) {
      latestTelemetry = {
        ...latestTelemetry,
        connection: buildConnectionMeta(),
        latestTrace
      };
      broadcastState(latestTelemetry);
    }
  };

  const handleStatusChange = (_connected: boolean) => {
    if (latestTelemetry) {
      latestTelemetry = {
        ...latestTelemetry,
        connection: buildConnectionMeta()
      };
      broadcastState(latestTelemetry);
    }
  };

  const mountAdapter = async (next: TargetAdapter): Promise<void> => {
    if (adapter) {
      await adapter.stop();
    }

    analyzer.reset();
    history = [];
    latestTrace = null;
    livePaused = false;
    liveCursor = 0;
    adapter = next;

    if (next instanceof ReplayQnxAdapter) {
      preAnalyzeReplayRecording(next);
    }

    adapter.onSnapshot(handleSnapshot);
    adapter.onTrace(handleTrace);
    adapter.onStatusChange(handleStatusChange);
    await adapter.start();
  };

  const switchAdapter = async (
    nextMode: TargetMode,
    opts?: { targetHost?: string; targetPort?: number; replayFile?: string }
  ): Promise<void> => {
    if (opts?.targetHost) targetHost = opts.targetHost;
    if (typeof opts?.targetPort === "number" && opts.targetPort > 0) targetPort = opts.targetPort;
    if (opts?.replayFile !== undefined) replayFile = opts.replayFile;

    let next: TargetAdapter;
    if (nextMode === "live") {
      next = new TcpQnxAdapter(targetHost, targetPort);
    } else if (nextMode === "replay") {
      next = new ReplayQnxAdapter(replayFile, Math.max(200, intervalMs), recordingsDir);
    } else {
      next = new MockQnxAdapter(intervalMs);
    }

    await mountAdapter(next);
  };

  const switchToParsedReplay = async (parsed: ParsedRecording): Promise<void> => {
    replayFile = parsed.file;
    const next = ReplayQnxAdapter.fromParsed(parsed, Math.max(200, intervalMs));
    await mountAdapter(next);
  };

  wss.on("connection", (ws) => {
    if (latestTelemetry && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(latestTelemetry));
    }
  });

  /* ---------- REST API Endpoints (SWARM_PLAN.md Frozen Contract) ---------- */

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({
      ok: true,
      mode: adapter?.mode ?? initialMode,
      connected: adapter?.isConnected() ?? false,
      uptimeMs: Date.now() - startedAt
    });
  });

  app.get("/api/state", (_req: Request, res: Response) => {
    if (!latestTelemetry) {
      res.status(503).json({
        ok: false,
        error: "No telemetry snapshot received yet",
        connection: buildConnectionMeta()
      });
      return;
    }
    res.json({
      ...latestTelemetry,
      connection: buildConnectionMeta()
    });
  });

  app.get("/api/anomalies", (_req: Request, res: Response) => {
    res.json({
      anomalies: latestTelemetry?.anomalies ?? [],
      deadlocks: latestTelemetry?.graph.deadlocks ?? [],
      piEvents: latestTelemetry?.piEvents ?? []
    });
  });

  app.get("/api/aps", (_req: Request, res: Response) => {
    const snap = latestTelemetry?.snapshot;
    const nodes = latestTelemetry?.graph.nodes ?? [];
    const processCpu = nodes
      .map((n) => ({
        pid: n.pid,
        name: n.name,
        role: n.role,
        apsPartitionId: n.apsPartitionId,
        cpuPct: n.cpuPct
      }))
      .sort((a, b) => b.cpuPct - a.cpuPct);

    res.json({
      apsEnabled: snap?.host.aps_enabled ?? false,
      partitions: snap?.aps ?? [],
      processCpu
    });
  });

  app.get("/api/trace/latest", (_req: Request, res: Response) => {
    res.json(latestTrace);
  });

  app.get("/api/recordings", (_req: Request, res: Response) => {
    res.json({ files: listRecordings(recordingsDir) });
  });

  app.post("/api/fault", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { scenario?: unknown; delayMs?: unknown; delay_ms?: unknown };
    const parsedScenario = FaultScenarioSchema.safeParse(body.scenario);
    if (!parsedScenario.success) {
      res.status(400).json({
        ok: false,
        error: "Invalid scenario. Expected one of: none, stall_reply, ipc_deadlock, prio_inversion, cpu_hog"
      });
      return;
    }

    const scenario: FaultScenario = parsedScenario.data;
    const rawDelay = body.delayMs ?? body.delay_ms;
    const delayMs = typeof rawDelay === "number" && Number.isFinite(rawDelay) ? rawDelay : undefined;

    if (!adapter) {
      res.status(503).json({ ok: false, error: "Adapter not initialized" });
      return;
    }

    const cmd: HostCommand = {
      v: 1,
      cmd: scenario === "none" ? "clear_fault" : "inject_fault",
      id: nextCmdId("fault"),
      scenario,
      ...(delayMs !== undefined ? { params: { delay_ms: delayMs } } : {})
    };
    const ack = await adapter.sendCommand(cmd);
    res.json({ ok: ack.ok, ack });
  });

  app.post("/api/fault/clear", async (_req: Request, res: Response) => {
    if (!adapter) {
      res.status(503).json({ ok: false, error: "Adapter not initialized" });
      return;
    }
    const cmd: HostCommand = {
      v: 1,
      cmd: "clear_fault",
      id: nextCmdId("clear"),
      scenario: "none"
    };
    const ack = await adapter.sendCommand(cmd);
    res.json({ ok: ack.ok, ack });
  });

  app.post("/api/trace/capture", async (req: Request, res: Response) => {
    if (!adapter) {
      res.status(503).json({ ok: false, error: "Adapter not initialized" });
      return;
    }
    const body = (req.body ?? {}) as { durationMs?: unknown; duration_ms?: unknown };
    const rawDur = body.durationMs ?? body.duration_ms;
    const durationMs =
      typeof rawDur === "number" && Number.isFinite(rawDur)
        ? Math.min(5000, Math.max(100, Math.round(rawDur)))
        : 1000;

    const id = nextCmdId("trace");
    const tracePromise = new Promise<TraceSummaryMessage | null>((resolve) => {
      const timer = setTimeout(() => {
        traceWaiters.delete(id);
        resolve(latestTrace);
      }, Math.min(6000, durationMs + 1500));
      traceWaiters.set(id, { resolve, timer });
    });

    const cmd: HostCommand = {
      v: 1,
      cmd: "capture_trace",
      id,
      duration_ms: durationMs
    };
    const ack = await adapter.sendCommand(cmd);
    const trace = await tracePromise;

    if (!trace) {
      res.status(503).json({ ok: false, error: ack.message ?? "trace_unavailable", trace: null });
      return;
    }

    res.json({ ok: ack.ok, trace });
  });

  const resolveTelemetryForIndex = (
    historyIndexRaw: unknown
  ): { telemetry: EnrichedTelemetry } | { status: number; error: string } => {
    if (historyIndexRaw === undefined || historyIndexRaw === null || historyIndexRaw === "") {
      if (!latestTelemetry) {
        return { status: 503, error: "No telemetry available yet" };
      }
      return { telemetry: { ...latestTelemetry, connection: buildConnectionMeta() } };
    }
    const idx = typeof historyIndexRaw === "number" ? historyIndexRaw : Number(historyIndexRaw);
    if (!Number.isInteger(idx) || idx < 0) {
      return { status: 400, error: "Invalid historyIndex" };
    }
    if (idx >= history.length) {
      return {
        status: 404,
        error: `History frame ${idx} out of range (totalFrames=${history.length})`
      };
    }
    return { telemetry: { ...history[idx]!, connection: buildConnectionMeta() } };
  };

  app.post("/api/diagnose", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { question?: unknown; historyIndex?: unknown };
    const resolved = resolveTelemetryForIndex(body.historyIndex);
    if ("error" in resolved) {
      res.status(resolved.status).json({ ok: false, error: resolved.error });
      return;
    }
    const question = typeof body.question === "string" ? body.question : undefined;
    const result = await diagnoseTelemetry(resolved.telemetry, question);
    res.json(result);
  });

  app.post("/api/incident-report", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { historyIndex?: unknown; question?: unknown };
    const resolved = resolveTelemetryForIndex(body.historyIndex);
    if ("error" in resolved) {
      res.status(resolved.status).json({ ok: false, error: resolved.error });
      return;
    }
    const question = typeof body.question === "string" ? body.question : undefined;
    const diagnosis = await diagnoseTelemetry(resolved.telemetry, question);
    const report = buildIncidentReport(resolved.telemetry, diagnosis, {
      trace: resolved.telemetry.latestTrace ?? latestTrace
    });
    res.json(report);
  });

  app.get("/api/incident-report.md", async (req: Request, res: Response) => {
    const resolved = resolveTelemetryForIndex(req.query.historyIndex);
    if ("error" in resolved) {
      res.status(resolved.status).json({ ok: false, error: resolved.error });
      return;
    }
    const question = typeof req.query.question === "string" ? req.query.question : undefined;
    const diagnosis = await diagnoseTelemetry(resolved.telemetry, question);
    const report = buildIncidentReport(resolved.telemetry, diagnosis, {
      trace: resolved.telemetry.latestTrace ?? latestTrace
    });
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${report.filename}"`);
    res.send(report.markdown);
  });

  app.post("/api/mode", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      mode?: unknown;
      targetHost?: unknown;
      targetPort?: unknown;
      replayFile?: unknown;
    };

    if (body.mode !== "live" && body.mode !== "mock" && body.mode !== "replay") {
      res.status(400).json({ ok: false, error: "mode must be 'live', 'mock', or 'replay'" });
      return;
    }

    try {
      await switchAdapter(body.mode, {
        targetHost: typeof body.targetHost === "string" ? body.targetHost : undefined,
        targetPort: typeof body.targetPort === "number" ? body.targetPort : undefined,
        replayFile: typeof body.replayFile === "string" ? body.replayFile : undefined
      });
      res.json({ ok: true, connection: buildConnectionMeta() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : "Failed to switch mode",
        connection: buildConnectionMeta()
      });
    }
  });

  app.post("/api/recording/start", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { label?: unknown; name?: unknown };
    const label =
      typeof body.label === "string"
        ? body.label
        : typeof body.name === "string"
          ? body.name
          : latestTelemetry?.snapshot.rig_metrics.active_fault ?? "session";
    const started = recorder.start(label);
    if (latestTelemetry) {
      latestTelemetry = { ...latestTelemetry, connection: buildConnectionMeta() };
      broadcastState(latestTelemetry);
    }
    res.json({
      ok: true,
      recording: true,
      file: started.file,
      frames: started.frames
    });
  });

  app.post("/api/recording/stop", async (_req: Request, res: Response) => {
    const stopped = await recorder.stop();
    if (latestTelemetry) {
      latestTelemetry = { ...latestTelemetry, connection: buildConnectionMeta() };
      broadcastState(latestTelemetry);
    }
    res.json({
      ok: true,
      recording: false,
      ...(stopped.file ? { file: stopped.file } : {}),
      frames: stopped.frames
    });
  });

  /* ---------- Stage 4A Additive Workbench REST Endpoints ---------- */

  app.get("/api/processes", (_req: Request, res: Response) => {
    if (!latestTelemetry) {
      res.json({ processes: [] as ProcessSummaryItem[] });
      return;
    }
    const nodeByPid = new Map(latestTelemetry.graph.nodes.map((n) => [n.pid, n]));
    const processes: ProcessSummaryItem[] = latestTelemetry.snapshot.processes.map((proc) => {
      const node = nodeByPid.get(proc.pid);
      let maxEff = 0;
      let maxBase = 0;
      let piActive = false;
      for (const t of proc.threads) {
        if (t.priority > maxEff) maxEff = t.priority;
        if (t.real_priority > maxBase) maxBase = t.real_priority;
        if (t.priority > t.real_priority) piActive = true;
      }
      return {
        pid: proc.pid,
        ppid: proc.ppid,
        ...(proc.uid !== undefined ? { uid: proc.uid } : {}),
        name: proc.name,
        role: proc.role,
        ...(proc.resmgr_path !== undefined ? { resmgrPath: proc.resmgr_path } : {}),
        threadCount: proc.threads.length,
        channelCount: proc.channels.length,
        maxEffectivePrio: node?.maxEffectivePrio ?? maxEff,
        maxBasePrio: node?.maxBasePrio ?? maxBase,
        piActive: node?.piActive ?? piActive,
        inDeadlock: node?.inDeadlock ?? false,
        cpuPct: node?.cpuPct ?? 0,
        ...(proc.aps_partition_id !== undefined ? { apsPartitionId: proc.aps_partition_id } : {})
      };
    });

    processes.sort((a, b) => {
      if (a.inDeadlock !== b.inDeadlock) return a.inDeadlock ? -1 : 1;
      if (a.piActive !== b.piActive) return a.piActive ? -1 : 1;
      if (b.maxEffectivePrio !== a.maxEffectivePrio) return b.maxEffectivePrio - a.maxEffectivePrio;
      return a.pid - b.pid;
    });

    res.json({ processes });
  });

  app.get("/api/process/:pid", (req: Request, res: Response) => {
    if (!latestTelemetry) {
      res.status(503).json({ ok: false, error: "No telemetry snapshot received yet" });
      return;
    }
    const pid = Number(req.params.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      res.status(400).json({ ok: false, error: "Invalid pid parameter" });
      return;
    }

    const snap = latestTelemetry.snapshot;
    const procByPid = new Map(snap.processes.map((p) => [p.pid, p]));
    const proc = procByPid.get(pid);
    if (!proc) {
      res.status(404).json({ ok: false, error: `Process PID ${pid} not found in latest snapshot` });
      return;
    }

    const node = latestTelemetry.graph.nodes.find((n) => n.pid === pid) ?? null;
    const parentProc = proc.ppid > 0 ? procByPid.get(proc.ppid) : undefined;
    const parent = parentProc ? { pid: parentProc.pid, name: parentProc.name } : null;
    const children = snap.processes
      .filter((p) => p.ppid === pid)
      .map((p) => ({ pid: p.pid, name: p.name, role: p.role }));

    const inboundEdges = latestTelemetry.graph.edges.filter((e) => e.toPid === pid);
    const outboundEdges = latestTelemetry.graph.edges.filter((e) => e.fromPid === pid);

    const activeConnections: ProcessConnectionItem[] = [];
    for (const t of proc.threads) {
      if (t.blocked.kind === "connect" && t.blocked.pid !== undefined) {
        const peer = procByPid.get(t.blocked.pid);
        activeConnections.push({
          direction: "outbound",
          tid: t.tid,
          peerPid: t.blocked.pid,
          peerName: peer?.name ?? `pid:${t.blocked.pid}`,
          chid: t.blocked.chid ?? 1,
          ...(t.blocked.coid !== undefined ? { coid: t.blocked.coid } : {}),
          ...(t.blocked.scoid !== undefined ? { scoid: t.blocked.scoid } : {}),
          state: t.state === "SEND" ? "SEND" : "REPLY"
        });
      }
    }
    for (const other of snap.processes) {
      if (other.pid === pid) continue;
      for (const t of other.threads) {
        if (t.blocked.kind === "connect" && t.blocked.pid === pid) {
          activeConnections.push({
            direction: "inbound",
            tid: t.tid,
            peerPid: other.pid,
            peerName: other.name,
            chid: t.blocked.chid ?? 1,
            ...(t.blocked.coid !== undefined ? { coid: t.blocked.coid } : {}),
            ...(t.blocked.scoid !== undefined ? { scoid: t.blocked.scoid } : {}),
            state: t.state === "SEND" ? "SEND" : "REPLY"
          });
        }
      }
    }

    const piEvents = latestTelemetry.piEvents.filter((e) => e.pid === pid);
    const anomalies = latestTelemetry.anomalies.filter((a) => a.involvedPids.includes(pid));
    const traceTalkers = (latestTelemetry.latestTrace?.top_talkers ?? []).filter(
      (t) => t.from === proc.name || t.to === proc.name
    );

    const detail: ProcessDetailResponse = {
      process: proc,
      node,
      parent,
      children,
      inboundEdges,
      outboundEdges,
      activeConnections,
      piEvents,
      anomalies,
      traceTalkers
    };
    res.json(detail);
  });

  app.get("/api/history", (_req: Request, res: Response) => {
    const frames = history.map((frame, index) => toHistorySummary(frame, index));
    res.json({
      frames,
      totalFrames: frames.length,
      playback: getPlaybackState()
    });
  });

  app.get("/api/history/:index", (req: Request, res: Response) => {
    const idx = Number(req.params.index);
    if (!Number.isInteger(idx) || idx < 0) {
      res.status(400).json({ ok: false, error: "Invalid history index" });
      return;
    }
    if (idx >= history.length) {
      res.status(404).json({
        ok: false,
        error: `History frame ${idx} out of range (totalFrames=${history.length})`
      });
      return;
    }
    res.json({
      ...history[idx]!,
      connection: buildConnectionMeta()
    });
  });

  app.post("/api/replay/control", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { action?: unknown; index?: unknown };
    if (body.action !== "pause" && body.action !== "resume" && body.action !== "seek") {
      res.status(400).json({
        ok: false,
        error: "action must be 'pause', 'resume', or 'seek'"
      });
      return;
    }

    if (adapter instanceof ReplayQnxAdapter) {
      if (body.action === "pause") {
        const playback = adapter.pause();
        res.json({ ok: true, playback });
        return;
      }
      if (body.action === "resume") {
        const playback = adapter.resume();
        res.json({ ok: true, playback });
        return;
      }
      const idx = Number(body.index);
      if (!Number.isFinite(idx)) {
        res.status(400).json({ ok: false, error: "seek requires a numeric index" });
        return;
      }
      const playback = adapter.seek(idx);
      res.json({ ok: true, playback });
      return;
    }

    // In live/mock mode, handle gracefully without crashing
    if (body.action === "pause") {
      livePaused = true;
    } else if (body.action === "resume") {
      livePaused = false;
      liveCursor = Math.max(0, history.length - 1);
    } else if (body.action === "seek") {
      const idx = Number(body.index);
      if (Number.isFinite(idx) && history.length > 0) {
        livePaused = true;
        liveCursor = Math.max(0, Math.min(history.length - 1, Math.round(idx)));
      }
    }
    res.json({ ok: true, playback: getPlaybackState() });
  });

  app.post("/api/replay/upload", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { filename?: unknown; content?: unknown };
    if (typeof body.content !== "string" || body.content.trim().length === 0) {
      res.status(400).json({ ok: false, error: "content must be a non-empty NDJSON string" });
      return;
    }
    const filename =
      typeof body.filename === "string" && body.filename.trim().length > 0
        ? path.basename(body.filename.trim())
        : "uploaded.qnxlens.ndjson";

    const parsed = parseNdjsonContent(body.content, filename);
    if (parsed.snapshots.length === 0) {
      res.status(400).json({
        ok: false,
        error: "No valid QNX-Lens v1 snapshot frames found in uploaded NDJSON",
        skippedLines: parsed.skippedLines
      });
      return;
    }

    try {
      await switchToParsedReplay(parsed);
      res.json({
        ok: true,
        file: parsed.file,
        frames: parsed.snapshots.length,
        traces: parsed.traces.length,
        skippedLines: parsed.skippedLines,
        connection: buildConnectionMeta(),
        playback: getPlaybackState()
      });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: err instanceof Error ? err.message : "Failed to load uploaded recording"
      });
    }
  });

  app.get("/api/export/perfetto", (req: Request, res: Response) => {
    const recordingQuery =
      typeof req.query.recording === "string" && req.query.recording.trim().length > 0
        ? req.query.recording.trim()
        : undefined;

    let snapshots: SnapshotMessage[];
    let traces: TraceSummaryMessage[];
    let label: string;

    if (recordingQuery) {
      try {
        const parsed = readRecordingFile(recordingQuery, recordingsDir);
        snapshots = parsed.snapshots;
        traces = parsed.traces;
        label = parsed.file.replace(/\.qnxlens\.ndjson$/i, "");
      } catch (err) {
        res.status(404).json({
          ok: false,
          error: err instanceof Error ? err.message : "Recording not found"
        });
        return;
      }
    } else if (adapter instanceof ReplayQnxAdapter) {
      snapshots = adapter.getSnapshots();
      traces = adapter.getTraces();
      label = adapter.replayFile.replace(/\.qnxlens\.ndjson$/i, "");
    } else {
      snapshots = history.map((h) => h.snapshot);
      traces = latestTrace ? [latestTrace] : [];
      label = `${adapter?.mode ?? initialMode}_${latestTelemetry?.snapshot.rig_metrics.active_fault ?? "capture"}`;
    }

    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "session";
    const doc = exportToPerfettoTrace(snapshots, traces);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="qnxlens-${safeLabel}.perfetto.json"`);
    res.send(JSON.stringify(doc, null, 2));
  });

  app.post("/api/target/probe", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { host?: unknown; port?: unknown; timeoutMs?: unknown };
    const probeHost = typeof body.host === "string" ? body.host : "";
    const probePort = typeof body.port === "number" ? body.port : Number(body.port);
    const timeoutMs =
      typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
        ? body.timeoutMs
        : 2500;

    const result = await probeQnxTarget(probeHost, probePort, timeoutMs);
    res.status(200).json(result);
  });

  /* ---------- Optional Static Web Console Serving (../web/dist) ---------- */
  if (fs.existsSync(path.join(staticDir, "index.html"))) {
    app.use(express.static(staticDir));
    app.get("*", (req: Request, res: Response, next) => {
      if (req.path.startsWith("/api/") || req.path.startsWith("/ws")) {
        next();
        return;
      }
      res.sendFile(path.join(staticDir, "index.html"));
    });
  }

  // Start initial adapter before binding HTTP port so first /api/state works immediately
  await switchAdapter(initialMode, { targetHost, targetPort, replayFile });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return {
    app,
    httpServer,
    wss,
    port: actualPort,
    host,
    getState: () => latestTelemetry,
    close: async () => {
      for (const waiter of traceWaiters.values()) {
        clearTimeout(waiter.timer);
      }
      traceWaiters.clear();

      if (recorder.isRecording()) {
        await recorder.stop();
      }
      if (adapter) {
        await adapter.stop();
        adapter = null;
      }
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  };
}

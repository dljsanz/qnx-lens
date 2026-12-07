import net from "node:net";
import { QnxMockTarget } from "@qnx-lens/mock-target";
import {
  CommandAckMessage,
  CommandAckMessageSchema,
  HostCommand,
  PlaybackState,
  SnapshotMessage,
  SnapshotMessageSchema,
  TraceSummaryMessage,
  TraceSummaryMessageSchema
} from "@qnx-lens/shared";
import {
  getRecordingsDir,
  listRecordings,
  ParsedRecording,
  readRecordingFile
} from "./recorder.js";

export type TargetMode = "live" | "mock" | "replay";

export interface TargetAdapter {
  readonly mode: TargetMode;
  readonly targetAddr: string;
  readonly replayFile?: string;
  isConnected(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendCommand(cmd: HostCommand): Promise<CommandAckMessage>;
  onSnapshot(cb: (snap: SnapshotMessage) => void): void;
  onTrace(cb: (trace: TraceSummaryMessage) => void): void;
  onStatusChange(cb: (connected: boolean) => void): void;
}

abstract class BaseTargetAdapter implements TargetAdapter {
  public abstract readonly mode: TargetMode;
  public abstract readonly targetAddr: string;
  public readonly replayFile?: string;

  protected snapshotListeners: Array<(snap: SnapshotMessage) => void> = [];
  protected traceListeners: Array<(trace: TraceSummaryMessage) => void> = [];
  protected statusListeners: Array<(connected: boolean) => void> = [];
  protected connected = false;

  public isConnected(): boolean {
    return this.connected;
  }

  public onSnapshot(cb: (snap: SnapshotMessage) => void): void {
    this.snapshotListeners.push(cb);
  }

  public onTrace(cb: (trace: TraceSummaryMessage) => void): void {
    this.traceListeners.push(cb);
  }

  public onStatusChange(cb: (connected: boolean) => void): void {
    this.statusListeners.push(cb);
  }

  protected emitSnapshot(snap: SnapshotMessage): void {
    for (const cb of this.snapshotListeners) cb(snap);
  }

  protected emitTrace(trace: TraceSummaryMessage): void {
    for (const cb of this.traceListeners) cb(trace);
  }

  protected setConnected(next: boolean): void {
    if (this.connected !== next) {
      this.connected = next;
      for (const cb of this.statusListeners) cb(next);
    }
  }

  public abstract start(): Promise<void>;
  public abstract stop(): Promise<void>;
  public abstract sendCommand(cmd: HostCommand): Promise<CommandAckMessage>;
}

/**
 * Live QNX 8.0 target adapter connecting over TCP NDJSON (default 127.0.0.1:9876)
 * with automatic exponential-backoff reconnect.
 */
export class TcpQnxAdapter extends BaseTargetAdapter {
  public readonly mode: TargetMode = "live";
  public readonly targetAddr: string;

  private readonly host: string;
  private readonly port: number;
  private socket: net.Socket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 500;
  private stopped = false;
  private rxBuf = "";

  private pendingAcks = new Map<
    string,
    { resolve: (ack: CommandAckMessage) => void; timer: NodeJS.Timeout }
  >();

  constructor(host = "127.0.0.1", port = 9876) {
    super();
    this.host = host;
    this.port = port;
    this.targetAddr = `${host}:${port}`;
  }

  public async start(): Promise<void> {
    this.stopped = false;
    this.connect();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [id, pending] of this.pendingAcks.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({
        v: 1,
        type: "ack",
        id,
        ok: false,
        message: "adapter_stopped"
      });
    }
    this.pendingAcks.clear();

    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    this.setConnected(false);
  }

  public async sendCommand(cmd: HostCommand): Promise<CommandAckMessage> {
    if (!this.socket || !this.connected || this.socket.destroyed) {
      return {
        v: 1,
        type: "ack",
        id: cmd.id,
        ok: false,
        message: `not_connected_to_${this.targetAddr}`
      };
    }

    return new Promise<CommandAckMessage>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(cmd.id);
        resolve({
          v: 1,
          type: "ack",
          id: cmd.id,
          ok: false,
          message: "command_timeout"
        });
      }, 5000);

      this.pendingAcks.set(cmd.id, { resolve, timer });
      try {
        this.socket!.write(`${JSON.stringify(cmd)}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pendingAcks.delete(cmd.id);
        resolve({
          v: 1,
          type: "ack",
          id: cmd.id,
          ok: false,
          message: err instanceof Error ? err.message : "write_failed"
        });
      }
    });
  }

  private connect(): void {
    if (this.stopped) return;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }

    this.rxBuf = "";
    const sock = net.createConnection({ host: this.host, port: this.port });
    sock.setEncoding("utf8");
    this.socket = sock;

    sock.on("connect", () => {
      this.reconnectDelayMs = 500;
      this.setConnected(true);
    });

    sock.on("data", (chunk: string) => {
      this.rxBuf += chunk;
      let nl = this.rxBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.rxBuf.slice(0, nl).trim();
        this.rxBuf = this.rxBuf.slice(nl + 1);
        if (line.length > 0) {
          this.handleLine(line);
        }
        nl = this.rxBuf.indexOf("\n");
      }
    });

    const handleDisconnect = () => {
      this.setConnected(false);
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    };

    sock.on("close", handleDisconnect);
    sock.on("error", () => {
      // 'close' fires right after 'error'; suppress unhandled error crash
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(3000, Math.round(this.reconnectDelayMs * 1.5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private handleLine(line: string): void {
    let raw: { type?: string };
    try {
      raw = JSON.parse(line) as { type?: string };
    } catch {
      return;
    }

    if (raw.type === "snapshot") {
      const parsed = SnapshotMessageSchema.safeParse(raw);
      if (parsed.success) {
        this.emitSnapshot(parsed.data);
      }
    } else if (raw.type === "trace_summary") {
      const parsed = TraceSummaryMessageSchema.safeParse(raw);
      if (parsed.success) {
        this.emitTrace(parsed.data);
      }
    } else if (raw.type === "ack") {
      const parsed = CommandAckMessageSchema.safeParse(raw);
      if (parsed.success) {
        const pending = this.pendingAcks.get(parsed.data.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAcks.delete(parsed.data.id);
          pending.resolve(parsed.data);
        }
      }
    }
  }
}

/**
 * In-process mock QNX 8.0 target adapter powered by @qnx-lens/mock-target.
 */
export class MockQnxAdapter extends BaseTargetAdapter {
  public readonly mode: TargetMode = "mock";
  public readonly targetAddr = "mock://qnx8-sim";

  private readonly target: QnxMockTarget;

  constructor(intervalMs = 250) {
    super();
    this.target = new QnxMockTarget({ intervalMs, sourceMode: "mock" });
    this.target.on("snapshot", (snap: SnapshotMessage) => this.emitSnapshot(snap));
    this.target.on("trace", (trace: TraceSummaryMessage) => this.emitTrace(trace));
  }

  public async start(): Promise<void> {
    this.setConnected(true);
    this.target.start();
  }

  public async stop(): Promise<void> {
    this.target.stop();
    this.setConnected(false);
  }

  public async sendCommand(cmd: HostCommand): Promise<CommandAckMessage> {
    return this.target.handleCommand(cmd);
  }
}

/**
 * Deterministic recording replay adapter looping a `.qnxlens.ndjson` file or
 * pre-parsed inline recording, with full pause / resume / seek Time-Travel controls.
 */
export class ReplayQnxAdapter extends BaseTargetAdapter {
  public readonly mode: TargetMode = "replay";
  public readonly targetAddr: string;
  public readonly replayFile: string;

  private readonly rawSnapshots: SnapshotMessage[];
  private readonly traces: TraceSummaryMessage[];
  private readonly intervalMs: number;
  private readonly recordingSpanNs: number;
  private timer: NodeJS.Timeout | null = null;
  private cursor = 0;
  private loopCount = 0;
  private paused = false;
  private started = false;

  public static fromParsed(parsed: ParsedRecording, intervalMs = 300): ReplayQnxAdapter {
    return new ReplayQnxAdapter(parsed, intervalMs);
  }

  constructor(
    filenameOrParsed?: string | ParsedRecording,
    intervalMs = 300,
    recordingsDir = getRecordingsDir()
  ) {
    super();

    let parsed: ParsedRecording;
    if (typeof filenameOrParsed === "object" && filenameOrParsed !== null) {
      parsed = filenameOrParsed;
    } else {
      const available = listRecordings(recordingsDir);
      const chosen = filenameOrParsed ?? available[0];
      if (!chosen) {
        throw new Error(`No .qnxlens.ndjson recordings found in ${recordingsDir}`);
      }
      parsed = readRecordingFile(chosen, recordingsDir);
    }

    if (parsed.snapshots.length === 0) {
      throw new Error(`Recording ${parsed.file} contains zero valid snapshot frames`);
    }

    this.replayFile = parsed.file;
    this.targetAddr = `replay://${parsed.file}`;
    this.rawSnapshots = parsed.snapshots.slice();
    this.traces = parsed.traces.slice();
    this.intervalMs = intervalMs;

    const firstTs = this.rawSnapshots[0]!.ts_ns;
    const lastTs = this.rawSnapshots[this.rawSnapshots.length - 1]!.ts_ns;
    const stepFallbackNs = intervalMs * 1_000_000;
    this.recordingSpanNs = Math.max(stepFallbackNs, lastTs - firstTs + stepFallbackNs);
  }

  public getSnapshots(): SnapshotMessage[] {
    return this.rawSnapshots.slice();
  }

  public getTraces(): TraceSummaryMessage[] {
    return this.traces.slice();
  }

  public getPlaybackState(): PlaybackState {
    return {
      mode: "replay",
      paused: this.paused,
      cursor: this.cursor,
      totalFrames: this.rawSnapshots.length,
      replayFile: this.replayFile
    };
  }

  public pause(): PlaybackState {
    this.paused = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    return this.getPlaybackState();
  }

  public resume(): PlaybackState {
    this.paused = false;
    if (this.started && !this.timer) {
      this.timer = setInterval(() => this.advanceAndEmit(), this.intervalMs);
    }
    return this.getPlaybackState();
  }

  public seek(index: number): PlaybackState {
    this.paused = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const clamped = Math.max(0, Math.min(this.rawSnapshots.length - 1, Math.round(index)));
    this.cursor = clamped;
    this.emitFrameAt(clamped, 0);
    return this.getPlaybackState();
  }

  public async start(): Promise<void> {
    this.started = true;
    this.paused = false;
    this.cursor = 0;
    this.loopCount = 0;
    this.setConnected(true);
    if (this.traces.length > 0) {
      this.emitTrace(this.traces[0]!);
    }
    this.emitFrameAt(0, 0);
    this.timer = setInterval(() => this.advanceAndEmit(), this.intervalMs);
  }

  public async stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.setConnected(false);
  }

  public async sendCommand(cmd: HostCommand): Promise<CommandAckMessage> {
    if (cmd.cmd === "ping") {
      return { v: 1, type: "ack", id: cmd.id, ok: true, message: "pong (replay)" };
    }
    if (cmd.cmd === "capture_trace") {
      const trace: TraceSummaryMessage =
        this.traces[0] ?? {
          v: 1,
          type: "trace_summary",
          id: cmd.id,
          ts_ns: Date.now() * 1_000_000,
          duration_ms: cmd.duration_ms ?? 1000,
          total_events: 18400,
          context_switches: 3120,
          ipc_calls: { msg_sendv: 1240, msg_receivev: 1235, msg_replyv: 1220, pulses: 480 },
          ipc_latency_us: { p50: 190, p95: 480, p99: 820, max: 1450 },
          top_talkers: [{ from: "brake_ctrl", to: "lidar_resmgr", count: 50, avg_us: 215 }]
        };
      this.emitTrace({ ...trace, id: cmd.id });
      return { v: 1, type: "ack", id: cmd.id, ok: true, message: "replay_trace_returned" };
    }
    return {
      v: 1,
      type: "ack",
      id: cmd.id,
      ok: false,
      message: "Replay mode is read-only; switch to mock or live mode to inject or clear faults."
    };
  }

  private advanceAndEmit(): void {
    if (this.paused) return;
    let next = this.cursor + 1;
    if (next >= this.rawSnapshots.length) {
      next = 0;
      this.loopCount += 1;
    }
    this.cursor = next;
    this.emitFrameAt(next, this.loopCount);
  }

  private emitFrameAt(index: number, loopIteration: number): void {
    const frame = this.rawSnapshots[index]!;
    const offsetNs = loopIteration * this.recordingSpanNs;
    this.emitSnapshot({
      ...frame,
      ts_ns: frame.ts_ns + offsetNs,
      host: {
        ...frame.host,
        source_mode: "replay"
      }
    });
  }
}

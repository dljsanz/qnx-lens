import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SnapshotMessage,
  SnapshotMessageSchema,
  TraceSummaryMessage,
  TraceSummaryMessageSchema
} from "@qnx-lens/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function getRecordingsDir(): string {
  if (process.env.QNX_LENS_RECORDINGS_DIR) {
    return path.resolve(process.env.QNX_LENS_RECORDINGS_DIR);
  }
  return path.resolve(__dirname, "../../../recordings");
}

export interface ParsedRecording {
  file: string;
  snapshots: SnapshotMessage[];
  traces: TraceSummaryMessage[];
  skippedLines: number;
}

export function listRecordings(dir = getRecordingsDir()): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".qnxlens.ndjson") && !f.startsWith("."))
    .sort();
}

export function parseNdjsonContent(content: string, fileLabel = "inline"): ParsedRecording {
  const snapshots: SnapshotMessage[] = [];
  const traces: TraceSummaryMessage[] = [];
  let skippedLines = 0;

  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as { type?: string };
      if (obj.type === "snapshot") {
        const res = SnapshotMessageSchema.safeParse(obj);
        if (res.success) {
          snapshots.push(res.data);
          continue;
        }
      } else if (obj.type === "trace_summary") {
        const res = TraceSummaryMessageSchema.safeParse(obj);
        if (res.success) {
          traces.push(res.data);
          continue;
        }
      }
      skippedLines += 1;
    } catch {
      skippedLines += 1;
    }
  }

  return { file: fileLabel, snapshots, traces, skippedLines };
}

export function readRecordingFile(filename: string, dir = getRecordingsDir()): ParsedRecording {
  const safeBase = path.basename(filename);
  const fullPath = path.isAbsolute(filename) ? filename : path.join(dir, safeBase);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Recording file not found: ${safeBase}`);
  }
  const content = fs.readFileSync(fullPath, "utf8");
  return parseNdjsonContent(content, safeBase);
}

export class SessionRecorder {
  private readonly dir: string;
  private stream: fs.WriteStream | null = null;
  private currentFile: string | null = null;
  private frames = 0;

  constructor(dir = getRecordingsDir()) {
    this.dir = dir;
  }

  public isRecording(): boolean {
    return this.stream !== null;
  }

  public getCurrentFile(): string | null {
    return this.currentFile;
  }

  public getFrameCount(): number {
    return this.frames;
  }

  public start(label?: string): { file: string; frames: number } {
    if (this.stream && this.currentFile) {
      return { file: this.currentFile, frames: this.frames };
    }
    fs.mkdirSync(this.dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const cleanLabel = (label ?? "session").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "session";
    const filename = `qnx8_${cleanLabel}_${stamp}.qnxlens.ndjson`;
    const fullPath = path.join(this.dir, filename);

    this.stream = fs.createWriteStream(fullPath, { flags: "a", encoding: "utf8" });
    this.currentFile = filename;
    this.frames = 0;

    return { file: filename, frames: 0 };
  }

  public recordSnapshot(snapshot: SnapshotMessage): void {
    if (!this.stream) return;
    const replayTagged: SnapshotMessage = {
      ...snapshot,
      host: {
        ...snapshot.host,
        source_mode: "replay"
      }
    };
    this.stream.write(`${JSON.stringify(replayTagged)}\n`);
    this.frames += 1;
  }

  public recordTrace(trace: TraceSummaryMessage): void {
    if (!this.stream) return;
    this.stream.write(`${JSON.stringify(trace)}\n`);
  }

  public async stop(): Promise<{ file: string | null; frames: number }> {
    const file = this.currentFile;
    const frames = this.frames;
    const stream = this.stream;
    this.stream = null;
    this.currentFile = null;
    this.frames = 0;

    if (stream) {
      await new Promise<void>((resolve) => {
        stream.end(() => resolve());
      });
    }
    return { file, frames };
  }
}

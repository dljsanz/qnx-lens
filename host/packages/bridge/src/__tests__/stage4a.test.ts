import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { startTcpServer } from "@qnx-lens/mock-target";
import {
  EnrichedTelemetry,
  HistoryFrameSummary,
  PerfettoTraceDocument,
  PlaybackState,
  ProcessDetailResponse,
  ProcessSummaryItem,
  TargetProbeResult
} from "@qnx-lens/shared";
import {
  createBridgeServer,
  exportToPerfettoTrace,
  parseNdjsonContent,
  readRecordingFile
} from "../index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliDistPath = path.resolve(__dirname, "../../dist/cli.js");

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliDistPath, ...args], {
      timeout: 15000
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? ""
    };
  }
}

describe("Stage 4A: Perfetto / Chrome Trace JSON Exporter", () => {
  it("exports real QNX 8.0 IPC deadlock recording with M, X, s/f, C, i events and merged spans", () => {
    const rec = readRecordingFile("qnx8_ipc_deadlock.qnxlens.ndjson");
    const doc = exportToPerfettoTrace(rec.snapshots, rec.traces);

    expect(doc.displayTimeUnit).toBe("ms");
    expect(doc.otherData.qnx_ver).toBe("8.0.0");
    expect(doc.otherData.kernel).toBe("procnto-smp-instr");
    expect(doc.otherData.frameCount).toBe(rec.snapshots.length);
    expect(doc.otherData.traceBurstCount).toBe(1);

    const phases = new Set(doc.traceEvents.map((e) => e.ph));
    expect(phases.has("M")).toBe(true);
    expect(phases.has("X")).toBe(true);
    expect(phases.has("s")).toBe(true);
    expect(phases.has("f")).toBe(true);
    expect(phases.has("C")).toBe(true);
    expect(phases.has("i")).toBe(true);

    const procNames = doc.traceEvents
      .filter((e) => e.ph === "M" && e.name === "process_name")
      .map((e) => String(e.args?.name ?? ""));
    expect(procNames.some((n) => n.includes("procnto-smp-instr"))).toBe(true);
    expect(procNames.some((n) => n.includes("brake_ctrl"))).toBe(true);
    expect(procNames.some((n) => n.includes("lidar_resmgr"))).toBe(true);

    const slices = doc.traceEvents.filter((e) => e.ph === "X");
    expect(slices.length).toBeGreaterThan(0);
    for (const s of slices) {
      expect(s.ts).toBeGreaterThanOrEqual(0);
      expect(s.dur).toBeGreaterThan(0);
      expect(s.cat).toBe("qnx.thread");
    }

    // Verify contiguous span merging reduced slice count below total frame*thread samples
    const totalThreadSamples = rec.snapshots.reduce(
      (sum, snap) => sum + snap.processes.reduce((ps, p) => ps + p.threads.length, 0),
      0
    );
    expect(slices.length).toBeLessThan(totalThreadSamples);

    const instantNames = doc.traceEvents.filter((e) => e.ph === "i").map((e) => e.name);
    expect(instantNames.some((n) => n.includes("IPC_DEADLOCK"))).toBe(true);
    expect(instantNames.some((n) => n.includes("TRACE_BURST"))).toBe(true);
  });

  it("exports real QNX 8.0 normal recording with non-negative timestamps and metadata", () => {
    const rec = readRecordingFile("qnx8_normal_pi.qnxlens.ndjson");
    const doc = exportToPerfettoTrace(rec.snapshots, rec.traces);

    expect(doc.traceEvents.length).toBeGreaterThan(0);
    expect(doc.traceEvents.some((e) => e.ph === "M" && e.name === "thread_name")).toBe(true);
    expect(doc.traceEvents.some((e) => e.ph === "C" && e.name === "brake_latency_us")).toBe(true);
    expect(doc.traceEvents.some((e) => e.ph === "i" && e.name.includes("TRACE_BURST"))).toBe(true);

    for (const ev of doc.traceEvents) {
      if (ev.ts !== undefined) expect(ev.ts).toBeGreaterThanOrEqual(0);
      if (ev.dur !== undefined) expect(ev.dur).toBeGreaterThan(0);
    }
  });
});

describe("Stage 4A: Bridge Workbench HTTP Endpoints", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("serves /api/processes, /api/process/:pid, /api/history, /api/replay/control, /api/replay/upload, and /api/export/perfetto", async () => {
    const server = await createBridgeServer({
      port: 0,
      mode: "replay",
      replayFile: "qnx8_ipc_deadlock.qnxlens.ndjson",
      intervalMs: 400
    });
    cleanups.push(() => server.close());
    const baseUrl = `http://127.0.0.1:${server.port}`;

    // 1. /api/processes
    const procsRes = (await (await fetch(`${baseUrl}/api/processes`)).json()) as {
      processes: ProcessSummaryItem[];
    };
    expect(procsRes.processes.length).toBeGreaterThanOrEqual(6);
    expect(procsRes.processes.some((p) => p.pid === 1 && p.name === "procnto-smp-instr")).toBe(true);

    // 2. /api/process/:pid (PID 1 kernel, lidar_resmgr, and 404 for unknown)
    const proc1 = (await (await fetch(`${baseUrl}/api/process/1`)).json()) as ProcessDetailResponse;
    expect(proc1.process.pid).toBe(1);
    expect(proc1.process.name).toBe("procnto-smp-instr");
    expect(proc1.children.length).toBeGreaterThan(0);

    const lidarSummary = procsRes.processes.find((p) => p.name === "lidar_resmgr")!;
    expect(lidarSummary).toBeDefined();
    const lidarDetail = (await (
      await fetch(`${baseUrl}/api/process/${lidarSummary.pid}`)
    ).json()) as ProcessDetailResponse;
    expect(lidarDetail.process.name).toBe("lidar_resmgr");
    expect(lidarDetail.activeConnections.length).toBeGreaterThanOrEqual(2);
    expect(lidarDetail.anomalies.some((a) => a.kind === "IPC_DEADLOCK")).toBe(true);

    const notFoundResp = await fetch(`${baseUrl}/api/process/999999`);
    expect(notFoundResp.status).toBe(404);
    const badPidResp = await fetch(`${baseUrl}/api/process/notanumber`);
    expect(badPidResp.status).toBe(400);

    // 3. /api/history & /api/history/:index (pre-analyzed all 20 frames immediately!)
    const histRes = (await (await fetch(`${baseUrl}/api/history`)).json()) as {
      frames: HistoryFrameSummary[];
      totalFrames: number;
      playback: PlaybackState;
    };
    expect(histRes.totalFrames).toBeGreaterThanOrEqual(20);
    expect(histRes.frames).toHaveLength(histRes.totalFrames);
    expect(histRes.playback.mode).toBe("replay");

    const frame5 = (await (await fetch(`${baseUrl}/api/history/5`)).json()) as EnrichedTelemetry;
    expect(frame5.snapshot.seq).toBe(histRes.frames[5]!.seq);
    expect((await fetch(`${baseUrl}/api/history/9999`)).status).toBe(404);

    // 4. /api/replay/control (pause, seek, resume)
    const pauseRes = (await (
      await fetch(`${baseUrl}/api/replay/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "pause" })
      })
    ).json()) as { ok: boolean; playback: PlaybackState };
    expect(pauseRes.ok).toBe(true);
    expect(pauseRes.playback.paused).toBe(true);

    const seekRes = (await (
      await fetch(`${baseUrl}/api/replay/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "seek", index: 7 })
      })
    ).json()) as { ok: boolean; playback: PlaybackState };
    expect(seekRes.ok).toBe(true);
    expect(seekRes.playback.cursor).toBe(7);

    const stateAfterSeek = (await (await fetch(`${baseUrl}/api/state`)).json()) as EnrichedTelemetry;
    expect(stateAfterSeek.snapshot.seq).toBe(histRes.frames[7]!.seq);

    const resumeRes = (await (
      await fetch(`${baseUrl}/api/replay/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resume" })
      })
    ).json()) as { ok: boolean; playback: PlaybackState };
    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.playback.paused).toBe(false);

    // 5. /api/export/perfetto (active replay & ?recording=...)
    const expResp = await fetch(`${baseUrl}/api/export/perfetto`);
    expect(expResp.status).toBe(200);
    expect(expResp.headers.get("content-disposition")).toContain(".perfetto.json");
    const expDoc = (await expResp.json()) as PerfettoTraceDocument;
    expect(expDoc.traceEvents.length).toBeGreaterThan(20);
    expect(expDoc.otherData.frameCount).toBe(histRes.totalFrames);

    const expByName = await fetch(
      `${baseUrl}/api/export/perfetto?recording=qnx8_normal_pi.qnxlens.ndjson`
    );
    expect(expByName.status).toBe(200);
    const expNormal = (await expByName.json()) as PerfettoTraceDocument;
    expect(expNormal.otherData.frameCount).toBeGreaterThanOrEqual(20);

    // 6. /api/replay/upload (invalid -> 400, valid -> switches inline replay)
    const badUpload = await fetch(`${baseUrl}/api/replay/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "broken.ndjson", content: "not json\n{}\n" })
    });
    expect(badUpload.status).toBe(400);

    const rawNormal = readRecordingFile("qnx8_normal_pi.qnxlens.ndjson");
    const uploadContent = [
      ...rawNormal.snapshots.slice(0, 5).map((s) => JSON.stringify(s)),
      ...rawNormal.traces.map((t) => JSON.stringify(t))
    ].join("\n");

    const goodUpload = (await (
      await fetch(`${baseUrl}/api/replay/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: "custom_drop.qnxlens.ndjson", content: uploadContent })
      })
    ).json()) as {
      ok: boolean;
      file: string;
      frames: number;
      traces: number;
      playback: PlaybackState;
    };
    expect(goodUpload.ok).toBe(true);
    expect(goodUpload.file).toBe("custom_drop.qnxlens.ndjson");
    expect(goodUpload.frames).toBe(5);
    expect(goodUpload.traces).toBe(1);
    expect(goodUpload.playback.totalFrames).toBe(5);
  });

  it("probes both unreachable TCP ports and live QNX-Lens TCP servers via POST /api/target/probe", async () => {
    const server = await createBridgeServer({ port: 0, mode: "mock", intervalMs: 150 });
    cleanups.push(() => server.close());
    const baseUrl = `http://127.0.0.1:${server.port}`;

    // Probe an unreachable port -> HTTP 200 with ok=false, never 500
    const badProbeResp = await fetch(`${baseUrl}/api/target/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: "127.0.0.1", port: 1, timeoutMs: 500 })
    });
    expect(badProbeResp.status).toBe(200);
    const badProbe = (await badProbeResp.json()) as TargetProbeResult;
    expect(badProbe.ok).toBe(false);
    expect(badProbe.protocolVerified).toBe(false);
    expect(badProbe.error).toBeTruthy();

    // Probe a live local mock TCP server -> HTTP 200 with ok=true & hostInfo
    const tcpMock = await startTcpServer(0, "127.0.0.1", { intervalMs: 100 });
    cleanups.push(() => tcpMock.close());

    const liveProbeResp = await fetch(`${baseUrl}/api/target/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: "127.0.0.1", port: tcpMock.port, timeoutMs: 2000 })
    });
    expect(liveProbeResp.status).toBe(200);
    const liveProbe = (await liveProbeResp.json()) as TargetProbeResult;
    expect(liveProbe.ok).toBe(true);
    expect(liveProbe.reachable).toBe(true);
    expect(liveProbe.protocolVerified).toBe(true);
    expect(liveProbe.rttMs).toBeGreaterThanOrEqual(1);
    expect(liveProbe.processCount).toBe(6);
    expect(liveProbe.hostInfo?.qnx_ver).toBe("8.0.0");
  });
});

describe("Stage 4A: qnx-lens Developer CLI", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("runs doctor with CI-ready exit codes (0 healthy, 1 warning, 2 critical, 3 error)", async () => {
    const healthy = await runCli(["doctor", "--file", "qnx8_normal_pi.qnxlens.ndjson"]);
    expect(healthy.code).toBe(0);
    expect(healthy.stdout).toContain("PASS");

    const warnThreshold = await runCli([
      "doctor",
      "--file",
      "qnx8_normal_pi.qnxlens.ndjson",
      "--p99-threshold-us",
      "50"
    ]);
    expect(warnThreshold.code).toBe(1);
    expect(warnThreshold.stdout).toContain("WARN");

    const critical = await runCli(["doctor", "--file", "qnx8_ipc_deadlock.qnxlens.ndjson"]);
    expect(critical.code).toBe(2);
    expect(critical.stdout).toContain("CRITICAL");
    expect(critical.stdout).toContain("MsgSendPulse");

    const missing = await runCli(["doctor", "--file", "does_not_exist_999.qnxlens.ndjson"]);
    expect(missing.code).toBe(3);
  });

  it("runs status --json, export-perfetto, and live TCP record cleanly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qnxlens-cli-test-"));
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // status --file ... --json
    const statusRes = await runCli([
      "status",
      "--file",
      "qnx8_ipc_deadlock.qnxlens.ndjson",
      "--json"
    ]);
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      deadlockCount: number;
      host: { qnx_ver: string };
    };
    expect(statusJson.deadlockCount).toBeGreaterThanOrEqual(1);
    expect(statusJson.host.qnx_ver).toBe("8.0.0");

    // export-perfetto --in ... --out <tmp>
    const perfettoOut = path.join(tmpDir, "deadlock.perfetto.json");
    const exportRes = await runCli([
      "export-perfetto",
      "--in",
      "qnx8_ipc_deadlock.qnxlens.ndjson",
      "--out",
      perfettoOut
    ]);
    expect(exportRes.code).toBe(0);
    expect(exportRes.stdout).toContain("https://ui.perfetto.dev");
    const exportedDoc = JSON.parse(fs.readFileSync(perfettoOut, "utf8")) as PerfettoTraceDocument;
    expect(exportedDoc.traceEvents.length).toBeGreaterThan(20);
    expect(exportedDoc.otherData.qnx_ver).toBe("8.0.0");

    // record --duration 400ms --target 127.0.0.1:<port> --out <tmp>
    const tcpMock = await startTcpServer(0, "127.0.0.1", { intervalMs: 100 });
    cleanups.push(() => tcpMock.close());

    const recOut = path.join(tmpDir, "live_capture.qnxlens.ndjson");
    const recRes = await runCli([
      "record",
      "--duration",
      "450ms",
      "--target",
      `127.0.0.1:${tcpMock.port}`,
      "--out",
      recOut
    ]);
    expect(recRes.code).toBe(0);
    const recParsed = parseNdjsonContent(fs.readFileSync(recOut, "utf8"), "live_capture");
    expect(recParsed.snapshots.length).toBeGreaterThanOrEqual(2);
    expect(recParsed.skippedLines).toBe(0);
  });
});

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { QnxMockTarget } from "@qnx-lens/mock-target";
import {
  DiagnosisResult,
  EnrichedTelemetry,
  FixPatch,
  IncidentReport,
  PlaybackState
} from "@qnx-lens/shared";
import {
  buildFixPatches,
  buildIncidentReport,
  createBridgeServer,
  diagnoseDeterministic,
  getRepoRoot,
  readRecordingFile,
  TelemetryAnalyzer,
  tryMergeLlmJson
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

function telemetryFromRecording(file: string, frameIndex = 0): EnrichedTelemetry {
  const rec = readRecordingFile(file);
  const analyzer = new TelemetryAnalyzer();
  const frames = rec.snapshots.map((snap) => {
    const res = analyzer.ingest(snap);
    return {
      snapshot: snap,
      connection: {
        mode: "replay" as const,
        connected: true,
        targetAddr: `replay://${file}`,
        recording: false,
        recordedFrames: rec.snapshots.length,
        replayFile: file
      },
      graph: {
        nodes: res.nodes,
        edges: res.edges,
        deadlocks: res.deadlocks
      },
      piEvents: res.piEvents,
      anomalies: res.anomalies,
      jitterHistory: res.jitterHistory,
      latestTrace: rec.traces[0] ?? null
    };
  });
  return frames[Math.min(frameIndex, frames.length - 1)]!;
}

function assertGitApplyCheck(patch: FixPatch, tmpDir: string): void {
  const repoRoot = getRepoRoot();
  const diffPath = path.join(tmpDir, `${patch.id}.diff`);
  fs.writeFileSync(diffPath, patch.unifiedDiff, "utf8");
  execFileSync("git", ["-C", repoRoot, "apply", "--check", diffPath], {
    stdio: "pipe"
  });
}

describe("Stage 4B: Unified-diff fixPatches & git apply --check", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("generates applyable unified diffs for real IPC deadlock and priority inversion recordings", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qnxlens-patch-check-"));
    tmpDirs.push(tmpDir);

    // 1. Real QNX 8.0 IPC deadlock recording
    const deadlockTelemetry = telemetryFromRecording("qnx8_ipc_deadlock.qnxlens.ndjson", 3);
    const deadlockDiag = diagnoseDeterministic(deadlockTelemetry);
    expect(deadlockDiag.fixPatches).toBeDefined();
    expect(deadlockDiag.fixPatches!.length).toBeGreaterThanOrEqual(2);
    expect(deadlockDiag.evidenceRefs).toBeDefined();
    expect(deadlockDiag.evidenceRefs!.length).toBeGreaterThanOrEqual(2);

    const files = deadlockDiag.fixPatches!.map((p) => p.file);
    expect(files).toContain("target/demo_rig/lidar_resmgr.c");
    expect(files).toContain("target/demo_rig/planner_node.c");
    for (const patch of deadlockDiag.fixPatches!) {
      expect(patch.unifiedDiff).toContain(`--- a/${patch.file}`);
      expect(patch.unifiedDiff).toContain(`+++ b/${patch.file}`);
      assertGitApplyCheck(patch, tmpDir);
    }

    // 2. Real QNX 8.0 priority inversion recording
    const prioTelemetry = telemetryFromRecording("qnx8_prio_inversion.qnxlens.ndjson", 0);
    const prioDiag = diagnoseDeterministic(prioTelemetry);
    expect(prioDiag.fixPatches).toBeDefined();
    expect(prioDiag.fixPatches!.length).toBe(1);
    expect(prioDiag.fixPatches![0]!.file).toBe("target/demo_rig/lidar_resmgr.c");
    expect(prioDiag.fixPatches![0]!.qnxApis).toContain("pthread_mutexattr_setprotocol");
    expect(prioDiag.fixPatches![0]!.unifiedDiff).toContain("PTHREAD_PRIO_INHERIT");
    assertGitApplyCheck(prioDiag.fixPatches![0]!, tmpDir);

    // 3. Healthy recording returns empty fixPatches
    const healthyTelemetry = telemetryFromRecording("qnx8_normal_pi.qnxlens.ndjson", 0);
    const healthyDiag = diagnoseDeterministic(healthyTelemetry);
    expect(healthyDiag.fixPatches).toEqual([]);
  });

  it("generates applyable unified diffs for RESMGR_STALL and standalone DEADLINE_MISS", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qnxlens-patch-check2-"));
    tmpDirs.push(tmpDir);

    // RESMGR_STALL
    const stallTarget = new QnxMockTarget({ initialFault: "stall_reply", seed: 11 });
    const stallAnalyzer = new TelemetryAnalyzer();
    const sSnap = stallTarget.generateSnapshot();
    const sRes = stallAnalyzer.ingest(sSnap);
    const stallPatches = buildFixPatches({
      snapshot: sSnap,
      connection: { mode: "mock", connected: true, targetAddr: "mock://sim", recording: false, recordedFrames: 0 },
      graph: { nodes: sRes.nodes, edges: sRes.edges, deadlocks: sRes.deadlocks },
      piEvents: sRes.piEvents,
      anomalies: sRes.anomalies,
      jitterHistory: sRes.jitterHistory,
      latestTrace: null
    });
    expect(stallPatches).toHaveLength(1);
    expect(stallPatches[0]!.file).toBe("target/demo_rig/lidar_resmgr.c");
    assertGitApplyCheck(stallPatches[0]!, tmpDir);

    // Standalone DEADLINE_MISS (active_fault === "none", but high latency)
    const normalTarget = new QnxMockTarget({ initialFault: "none", seed: 22 });
    const dSnap = normalTarget.generateSnapshot();
    dSnap.rig_metrics.brake_last_latency_us = 28_000;
    dSnap.rig_metrics.brake_p99_us = 31_000;
    dSnap.rig_metrics.deadline_misses = 3;
    const dRes = new TelemetryAnalyzer().ingest(dSnap);
    // Keep only DEADLINE_MISS to test standalone branch
    const deadlineOnlyAnomalies = dRes.anomalies.filter((a) => a.kind === "DEADLINE_MISS");
    expect(deadlineOnlyAnomalies).toHaveLength(1);
    const deadlinePatches = buildFixPatches({
      snapshot: dSnap,
      connection: { mode: "mock", connected: true, targetAddr: "mock://sim", recording: false, recordedFrames: 0 },
      graph: { nodes: dRes.nodes, edges: dRes.edges, deadlocks: [] },
      piEvents: dRes.piEvents,
      anomalies: deadlineOnlyAnomalies,
      jitterHistory: dRes.jitterHistory,
      latestTrace: null
    });
    expect(deadlinePatches).toHaveLength(1);
    expect(deadlinePatches[0]!.file).toBe("target/demo_rig/brake_ctrl.c");
    expect(deadlinePatches[0]!.qnxApis).toContain("clock_nanosleep");
    assertGitApplyCheck(deadlinePatches[0]!, tmpDir);
  });

  it("preserves evidenceRefs and fixPatches when LLM response is merged", () => {
    const telemetry = telemetryFromRecording("qnx8_ipc_deadlock.qnxlens.ndjson", 3);
    const base = diagnoseDeterministic(telemetry);
    const merged = tryMergeLlmJson(
      JSON.stringify({
        headline: "Refined LLM Headline",
        rootCause: "Refined LLM Root Cause",
        qnxMechanism: "Refined QNX Mechanism",
        severity: "critical"
      }),
      base
    );
    expect(merged).not.toBeNull();
    expect(merged!.engine).toBe("hybrid_llm");
    expect(merged!.evidenceRefs).toEqual(base.evidenceRefs);
    expect(merged!.fixPatches).toEqual(base.fixPatches);
  });
});

describe("Stage 4B: Markdown Incident Report", () => {
  it("renders complete GitHub-flavored Markdown with Proposed fix diff blocks and trace burst", () => {
    const telemetry = telemetryFromRecording("qnx8_ipc_deadlock.qnxlens.ndjson", 3);
    const diag = diagnoseDeterministic(telemetry);
    const report = buildIncidentReport(telemetry, diag);

    expect(report.severity).toBe("critical");
    expect(report.filename).toMatch(/^qnxlens-incident-ipc_deadlock-.*\.md$/);
    expect(report.markdown).toContain(`# ${diag.headline}`);
    expect(report.markdown).toContain("## Impact");
    expect(report.markdown).toContain("## Root cause");
    expect(report.markdown).toContain("## QNX mechanism");
    expect(report.markdown).toContain("## Evidence");
    expect(report.markdown).toContain("## Blocked threads");
    expect(report.markdown).toContain("## Proposed fix");
    expect(report.markdown).toContain("```diff");
    expect(report.markdown).toContain("target/demo_rig/lidar_resmgr.c");
    expect(report.markdown).toContain("## Verification");
    expect(report.markdown).toContain("- [ ] ");
    expect(report.markdown).toContain("## Trace burst");
    expect(report.markdown).toContain("Generated by QNX-Lens 1.0.0 · deterministic engine");
  });
});

describe("Stage 4B: Bridge Incident Report, Diagnose historyIndex & Replay Seek-Pause", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("serves POST /api/incident-report, GET /api/incident-report.md, and POST /api/diagnose with historyIndex", async () => {
    const server = await createBridgeServer({
      port: 0,
      mode: "replay",
      replayFile: "qnx8_ipc_deadlock.qnxlens.ndjson",
      intervalMs: 120
    });
    cleanups.push(() => server.close());
    const baseUrl = `http://127.0.0.1:${server.port}`;

    // POST /api/incident-report (with explicit historyIndex)
    const irResp = await fetch(`${baseUrl}/api/incident-report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ historyIndex: 3, question: "Why did braking halt?" })
    });
    expect(irResp.status).toBe(200);
    const report = (await irResp.json()) as IncidentReport;
    expect(report.severity).toBe("critical");
    expect(report.filename).toMatch(/^qnxlens-incident-ipc_deadlock-.*\.md$/);
    expect(report.markdown).toContain("## Proposed fix");
    expect(report.markdown).toContain("```diff");

    // GET /api/incident-report.md
    const mdResp = await fetch(`${baseUrl}/api/incident-report.md`);
    expect(mdResp.status).toBe(200);
    expect(mdResp.headers.get("content-type")).toContain("text/markdown");
    expect(mdResp.headers.get("content-disposition")).toContain(".md");
    const mdText = await mdResp.text();
    expect(mdText).toContain("## Proposed fix");
    expect(mdText).toContain("```diff");

    // POST /api/diagnose honors historyIndex (valid, 400 bad, 404 out of range)
    const diagResp = await fetch(`${baseUrl}/api/diagnose`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ historyIndex: 2 })
    });
    expect(diagResp.status).toBe(200);
    const diag = (await diagResp.json()) as DiagnosisResult;
    expect(diag.fixPatches && diag.fixPatches.length).toBeGreaterThanOrEqual(2);
    expect(diag.evidenceRefs && diag.evidenceRefs.length).toBeGreaterThanOrEqual(2);

    const badDiag = await fetch(`${baseUrl}/api/diagnose`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ historyIndex: -1 })
    });
    expect(badDiag.status).toBe(400);

    const oobDiag = await fetch(`${baseUrl}/api/diagnose`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ historyIndex: 9999 })
    });
    expect(oobDiag.status).toBe(404);
  });

  it("returns 503 on /api/incident-report and /api/incident-report.md when no telemetry has arrived", async () => {
    const server = await createBridgeServer({
      port: 0,
      mode: "live",
      targetHost: "127.0.0.1",
      targetPort: 1
    });
    cleanups.push(() => server.close());
    const baseUrl = `http://127.0.0.1:${server.port}`;

    const postResp = await fetch(`${baseUrl}/api/incident-report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    expect(postResp.status).toBe(503);

    const getResp = await fetch(`${baseUrl}/api/incident-report.md`);
    expect(getResp.status).toBe(503);
  });

  it("makes replay seek imply pause and holds the sought frame until resume (#35)", async () => {
    const server = await createBridgeServer({
      port: 0,
      mode: "replay",
      replayFile: "qnx8_ipc_deadlock.qnxlens.ndjson",
      intervalMs: 80
    });
    cleanups.push(() => server.close());
    const baseUrl = `http://127.0.0.1:${server.port}`;

    // Seek directly without calling pause first
    const seekResp = (await (
      await fetch(`${baseUrl}/api/replay/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "seek", index: 7 })
      })
    ).json()) as { ok: boolean; playback: PlaybackState };

    expect(seekResp.ok).toBe(true);
    expect(seekResp.playback.paused).toBe(true);
    expect(seekResp.playback.cursor).toBe(7);

    // Wait longer than 2 playback ticks (intervalMs is clamped >= 200ms in replay switchAdapter)
    await new Promise((r) => setTimeout(r, 450));

    const histAfterWait = (await (await fetch(`${baseUrl}/api/history`)).json()) as {
      playback: PlaybackState;
    };
    expect(histAfterWait.playback.paused).toBe(true);
    expect(histAfterWait.playback.cursor).toBe(7);

    // Resume advances playback again
    const resumeResp = (await (
      await fetch(`${baseUrl}/api/replay/control`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resume" })
      })
    ).json()) as { ok: boolean; playback: PlaybackState };
    expect(resumeResp.ok).toBe(true);
    expect(resumeResp.playback.paused).toBe(false);

    await new Promise((r) => setTimeout(r, 320));
    const histAfterResume = (await (await fetch(`${baseUrl}/api/history`)).json()) as {
      playback: PlaybackState;
    };
    expect(histAfterResume.playback.cursor).not.toBe(7);
  });
});

describe("Stage 4B: CLI doctor --report and --json fixPatches", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("writes incident report via --report and includes fixPatches in --json output", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qnxlens-cli-4b-"));
    tmpDirs.push(tmpDir);
    const outMd = path.join(tmpDir, "incident.md");

    const res = await runCli([
      "doctor",
      "--file",
      "qnx8_ipc_deadlock.qnxlens.ndjson",
      "--report",
      outMd,
      "--json"
    ]);
    expect(res.code).toBe(2);

    const parsed = JSON.parse(res.stdout) as {
      status: string;
      reportPath: string;
      fixPatches: FixPatch[];
      evidenceRefs: unknown[];
    };
    expect(parsed.status).toBe("critical");
    expect(parsed.reportPath).toBe(outMd);
    expect(parsed.fixPatches.length).toBeGreaterThanOrEqual(2);
    expect(parsed.evidenceRefs.length).toBeGreaterThanOrEqual(2);

    const md = fs.readFileSync(outMd, "utf8");
    expect(md).toContain("## Proposed fix");
    expect(md).toContain("```diff");
    expect(md).toContain("target/demo_rig/lidar_resmgr.c");
  });
});

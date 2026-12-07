import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { QnxMockTarget, startTcpServer } from "@qnx-lens/mock-target";
import { EnrichedTelemetry, SnapshotMessage } from "@qnx-lens/shared";
import {
  analyzeSnapshot,
  createBridgeServer,
  diagnoseDeterministic,
  diagnoseTelemetry,
  findDeadlockSccs,
  listRecordings,
  parseNdjsonContent,
  readRecordingFile,
  ReplayQnxAdapter,
  TcpQnxAdapter,
  TelemetryAnalyzer
} from "../index.js";

function buildTelemetryForScenario(
  scenario: "none" | "stall_reply" | "ipc_deadlock" | "prio_inversion" | "cpu_hog"
): EnrichedTelemetry {
  const target = new QnxMockTarget({ initialFault: scenario, seed: 4242 });
  const analyzer = new TelemetryAnalyzer();
  const snap1 = target.generateSnapshot();
  analyzer.ingest(snap1);
  const snap2 = target.generateSnapshot();
  const analysis = analyzer.ingest(snap2);

  return {
    snapshot: snap2,
    connection: {
      mode: "mock",
      connected: true,
      targetAddr: "mock://qnx8-sim",
      recording: false,
      recordedFrames: 0
    },
    graph: {
      nodes: analysis.nodes,
      edges: analysis.edges,
      deadlocks: analysis.deadlocks
    },
    piEvents: analysis.piEvents,
    anomalies: analysis.anomalies,
    jitterHistory: analysis.jitterHistory,
    latestTrace: target.generateTraceSummary(`trace_${scenario}`, 1000)
  };
}

describe("graphEngine: Tarjan SCC deadlock detection", () => {
  it("returns no cycles on an acyclic Wait-For DAG", () => {
    const adj = new Map<number, Set<number>>([
      [202, new Set([201])],
      [203, new Set([201])],
      [201, new Set([1])]
    ]);
    expect(findDeadlockSccs(adj)).toEqual([]);
  });

  it("detects a 2-process cycle and ignores non-cycle upstream waiters", () => {
    const adj = new Map<number, Set<number>>([
      [202, new Set([201])],
      [201, new Set([203])],
      [203, new Set([201])]
    ]);
    const cycles = findDeadlockSccs(adj);
    expect(cycles).toEqual([[201, 203]]);
  });

  it("detects a 3-process circular IPC deadlock", () => {
    const adj = new Map<number, Set<number>>([
      [301, new Set([302])],
      [302, new Set([303])],
      [303, new Set([301])],
      [400, new Set([301])]
    ]);
    const cycles = findDeadlockSccs(adj);
    expect(cycles).toEqual([[301, 302, 303]]);
  });

  it("detects lidar_resmgr <-> planner_node deadlock starving brake_ctrl in mock snapshot", () => {
    const telemetry = buildTelemetryForScenario("ipc_deadlock");
    expect(telemetry.graph.deadlocks).toHaveLength(1);
    const cycle = telemetry.graph.deadlocks[0]!;
    expect(cycle.pids).toEqual([201, 203]);
    expect(cycle.names).toEqual(["lidar_resmgr", "planner_node"]);
    expect(cycle.edges.length).toBeGreaterThanOrEqual(2);

    const lidarNode = telemetry.graph.nodes.find((n) => n.pid === 201);
    const plannerNode = telemetry.graph.nodes.find((n) => n.pid === 203);
    const brakeNode = telemetry.graph.nodes.find((n) => n.pid === 202);
    expect(lidarNode?.inDeadlock).toBe(true);
    expect(plannerNode?.inDeadlock).toBe(true);
    expect(brakeNode?.inDeadlock).toBe(false);

    const deadlockAnomaly = telemetry.anomalies.find((a) => a.kind === "IPC_DEADLOCK");
    expect(deadlockAnomaly).toBeDefined();
    expect(deadlockAnomaly?.severity).toBe("critical");
    expect(deadlockAnomaly?.involvedNames).toContain("brake_ctrl");
  });
});

describe("graphEngine: Priority Inheritance, Priority Inversion, Stall & APS", () => {
  it("detects active QNX Priority Inheritance (15 -> 50) under healthy baseline with zero anomalies", () => {
    const telemetry = buildTelemetryForScenario("none");
    expect(telemetry.graph.deadlocks).toHaveLength(0);
    expect(telemetry.anomalies).toHaveLength(0);

    const pi = telemetry.piEvents.find((e) => e.processName === "lidar_resmgr");
    expect(pi).toBeDefined();
    expect(pi?.basePrio).toBe(15);
    expect(pi?.effectivePrio).toBe(50);
    expect(pi?.boostDelta).toBe(35);
    expect(pi?.causedByName).toBe("brake_ctrl");

    const lidarNode = telemetry.graph.nodes.find((n) => n.name === "lidar_resmgr");
    expect(lidarNode?.piActive).toBe(true);
  });

  it("detects unmitigated PRIORITY_INVERSION on non-PI mutex", () => {
    const telemetry = buildTelemetryForScenario("prio_inversion");
    const piInv = telemetry.anomalies.find((a) => a.kind === "PRIORITY_INVERSION");
    expect(piInv).toBeDefined();
    expect(piInv?.severity).toBe("critical");
    expect(piInv?.involvedNames).toContain("lidar_resmgr");
    expect(piInv?.involvedNames).toContain("infotainment_hog");
    expect(piInv?.involvedNames).toContain("brake_ctrl");
  });

  it("detects RESMGR_STALL and DEADLINE_MISS on stall_reply", () => {
    const telemetry = buildTelemetryForScenario("stall_reply");
    const stall = telemetry.anomalies.find((a) => a.kind === "RESMGR_STALL");
    const deadline = telemetry.anomalies.find((a) => a.kind === "DEADLINE_MISS");
    expect(stall).toBeDefined();
    expect(deadline).toBeDefined();
    expect(telemetry.graph.deadlocks).toHaveLength(0);
  });

  it("detects APS_SATURATION on cpu_hog while confirming SafetyBrake stays protected (no DEADLINE_MISS)", () => {
    const telemetry = buildTelemetryForScenario("cpu_hog");
    const apsSat = telemetry.anomalies.find((a) => a.kind === "APS_SATURATION");
    const deadline = telemetry.anomalies.find((a) => a.kind === "DEADLINE_MISS");
    expect(apsSat).toBeDefined();
    expect(apsSat?.evidence.partitionName).toBe("Infotainment");
    expect(apsSat?.evidence.safetyProtected).toBe(true);
    expect(deadline).toBeUndefined();
  });

  it("clears all active anomalies immediately after fault recovery even with cumulative deadline_misses > 0", () => {
    const target = new QnxMockTarget({ initialFault: "ipc_deadlock", seed: 77 });
    const analyzer = new TelemetryAnalyzer();
    analyzer.ingest(target.generateSnapshot());
    const faultRes = analyzer.ingest(target.generateSnapshot());
    expect(faultRes.anomalies.some((a) => a.kind === "IPC_DEADLOCK")).toBe(true);
    expect(target.getSnapshot().rig_metrics.deadline_misses).toBeGreaterThan(0);

    target.setFault("none");
    const recoveredSnap = target.generateSnapshot();
    const recRes = analyzer.ingest(recoveredSnap);
    expect(recoveredSnap.rig_metrics.deadline_misses).toBeGreaterThan(0);
    expect(recRes.anomalies).toHaveLength(0);
    expect(recRes.deadlocks).toHaveLength(0);
  });

  it("caps rolling jitterHistory at 120 points", () => {
    const target = new QnxMockTarget({ initialFault: "none", seed: 123 });
    const analyzer = new TelemetryAnalyzer();
    for (let i = 0; i < 140; i += 1) {
      analyzer.ingest(target.generateSnapshot());
    }
    expect(analyzer.getJitterHistory()).toHaveLength(120);
    expect(analyzer.getJitterHistory()[0]!.seq).toBe(21);
    expect(analyzer.getJitterHistory()[119]!.seq).toBe(140);
  });
});

describe("anomalyRules & aiCopilot: Deterministic zero-API-key diagnosis", () => {
  it("produces accurate QNX 8.0 deterministic diagnoses for all 5 states", async () => {
    process.env.QNX_LENS_DISABLE_LLM = "1";

    const deadlockDiag = await diagnoseTelemetry(buildTelemetryForScenario("ipc_deadlock"));
    expect(deadlockDiag.engine).toBe("deterministic");
    expect(deadlockDiag.severity).toBe("critical");
    expect(deadlockDiag.headline).toContain("Deadlock");
    expect(deadlockDiag.recommendedFixC).toContain("MsgSendPulse");
    expect(deadlockDiag.evidenceChain.length).toBeGreaterThanOrEqual(3);

    const prioDiag = diagnoseDeterministic(buildTelemetryForScenario("prio_inversion"));
    expect(prioDiag.severity).toBe("critical");
    expect(prioDiag.recommendedFixC).toContain("PTHREAD_PRIO_INHERIT");

    const stallDiag = diagnoseDeterministic(buildTelemetryForScenario("stall_reply"));
    expect(stallDiag.recommendedFixC).toContain("thread_pool_create");

    const apsDiag = diagnoseDeterministic(buildTelemetryForScenario("cpu_hog"));
    expect(apsDiag.severity).toBe("warning");
    expect(apsDiag.headline).toContain("Isolated");
    expect(apsDiag.recommendedFixC).toContain("SCHED_APS_MODIFY_PARTITION");

    const healthyDiag = diagnoseDeterministic(buildTelemetryForScenario("none"), "Is PI working?");
    expect(healthyDiag.severity).toBe("healthy");
    expect(healthyDiag.headline).toContain("Priority Inheritance");
    expect(healthyDiag.headline).toContain("Is PI working?");
  });
});

describe("recorder & ReplayQnxAdapter: Golden .qnxlens.ndjson recordings", () => {
  it("lists and parses all 3 golden sample recordings cleanly", () => {
    const files = listRecordings();
    expect(files).toContain("qnx8_normal_pi.qnxlens.ndjson");
    expect(files).toContain("qnx8_ipc_deadlock.qnxlens.ndjson");
    expect(files).toContain("qnx8_prio_inversion.qnxlens.ndjson");

    const normalRec = readRecordingFile("qnx8_normal_pi.qnxlens.ndjson");
    const deadlockRec = readRecordingFile("qnx8_ipc_deadlock.qnxlens.ndjson");
    const prioRec = readRecordingFile("qnx8_prio_inversion.qnxlens.ndjson");

    for (const rec of [normalRec, deadlockRec, prioRec]) {
      expect(rec.snapshots.length).toBeGreaterThanOrEqual(20);
      expect(rec.traces).toHaveLength(1);
      expect(rec.skippedLines).toBe(0);
      expect(rec.snapshots[0]!.host.source_mode).toBe("live_qnx");
      expect(rec.snapshots[0]!.host.qnx_ver).toBe("8.0.0");
      expect(rec.snapshots[0]!.host.kernel).toBe("procnto-smp-instr");
    }

    const normalAnalysis = analyzeSnapshot(normalRec.snapshots[0]!);
    expect(normalAnalysis.anomalies).toHaveLength(0);
    expect(normalAnalysis.deadlocks).toHaveLength(0);

    const deadlockAnalysis = analyzeSnapshot(deadlockRec.snapshots[0]!);
    expect(deadlockAnalysis.deadlocks.length).toBeGreaterThanOrEqual(1);
    expect(deadlockAnalysis.anomalies.some((a) => a.kind === "IPC_DEADLOCK")).toBe(true);
    expect(deadlockAnalysis.piEvents.length).toBeGreaterThanOrEqual(1);

    const prioAnalyses = prioRec.snapshots.map((s) => analyzeSnapshot(s));
    expect(
      prioAnalyses.some((res) =>
        res.anomalies.some((a) => a.kind === "PRIORITY_INVERSION" || a.kind === "DEADLINE_MISS")
      )
    ).toBe(true);
    expect(
      prioAnalyses.some((res) => res.anomalies.some((a) => a.kind === "PRIORITY_INVERSION"))
    ).toBe(true);
  });

  it("skips malformed lines gracefully in parseNdjsonContent", () => {
    const valid = new QnxMockTarget({ sourceMode: "replay" }).generateSnapshot();
    const content = `not json\n{"type":"unknown"}\n${JSON.stringify(valid)}\n`;
    const parsed = parseNdjsonContent(content, "test.ndjson");
    expect(parsed.snapshots).toHaveLength(1);
    expect(parsed.skippedLines).toBe(2);
  });

  it("streams snapshots via ReplayQnxAdapter", async () => {
    const adapter = new ReplayQnxAdapter("qnx8_ipc_deadlock.qnxlens.ndjson", 50);
    const received: SnapshotMessage[] = [];
    adapter.onSnapshot((s) => received.push(s));
    await adapter.start();
    await new Promise((r) => setTimeout(r, 80));
    await adapter.stop();

    expect(received.length).toBeGreaterThanOrEqual(1);
    expect(received[0]!.host.source_mode).toBe("replay");
  });
});

describe("End-to-end TCP Wire Protocol & Bridge REST/WS Server", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("connects TcpQnxAdapter to startTcpServer over real TCP NDJSON and exchanges commands", async () => {
    const tcpMock = await startTcpServer(0, "127.0.0.1", { intervalMs: 100 });
    cleanups.push(() => tcpMock.close());

    const adapter = new TcpQnxAdapter("127.0.0.1", tcpMock.port);
    cleanups.push(() => adapter.stop());

    const snaps: SnapshotMessage[] = [];
    adapter.onSnapshot((s) => snaps.push(s));
    await adapter.start();

    // Wait for connection and initial snapshot
    for (let i = 0; i < 30 && (!adapter.isConnected() || snaps.length === 0); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(adapter.isConnected()).toBe(true);
    expect(snaps.length).toBeGreaterThanOrEqual(1);

    const injectAck = await adapter.sendCommand({
      v: 1,
      cmd: "inject_fault",
      id: "t1",
      scenario: "ipc_deadlock"
    });
    expect(injectAck.ok).toBe(true);

    const traceAck = await adapter.sendCommand({
      v: 1,
      cmd: "capture_trace",
      id: "t2",
      duration_ms: 500
    });
    expect(traceAck.ok).toBe(true);

    const clearAck = await adapter.sendCommand({
      v: 1,
      cmd: "clear_fault",
      id: "t3"
    });
    expect(clearAck.ok).toBe(true);
  });

  it("serves all SWARM_PLAN REST endpoints and WS /ws push cleanly", async () => {
    const server = await createBridgeServer({ port: 0, mode: "mock", intervalMs: 120 });
    cleanups.push(() => server.close());
    const baseUrl = `http://127.0.0.1:${server.port}`;

    // Health & initial state
    const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as {
      ok: boolean;
      mode: string;
      connected: boolean;
    };
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("mock");
    expect(health.connected).toBe(true);

    const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as EnrichedTelemetry;
    expect(state.snapshot.v).toBe(1);
    expect(state.piEvents.length).toBeGreaterThanOrEqual(1);

    // WebSocket initial push
    const wsPayload = await new Promise<EnrichedTelemetry>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      ws.once("message", (data) => {
        ws.close();
        resolve(JSON.parse(data.toString()) as EnrichedTelemetry);
      });
      ws.once("error", reject);
    });
    expect(wsPayload.snapshot.type).toBe("snapshot");

    // Inject ipc_deadlock & diagnose
    const faultResp = (await (
      await fetch(`${baseUrl}/api/fault`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenario: "ipc_deadlock" })
      })
    ).json()) as { ok: boolean };
    expect(faultResp.ok).toBe(true);

    const anomaliesResp = (await (await fetch(`${baseUrl}/api/anomalies`)).json()) as {
      deadlocks: unknown[];
      anomalies: Array<{ kind: string }>;
    };
    expect(anomaliesResp.deadlocks).toHaveLength(1);
    expect(anomaliesResp.anomalies.some((a) => a.kind === "IPC_DEADLOCK")).toBe(true);

    const diagResp = (await (
      await fetch(`${baseUrl}/api/diagnose`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: "Why did brake_ctrl stall?" })
      })
    ).json()) as { severity: string; recommendedFixC: string };
    expect(diagResp.severity).toBe("critical");
    expect(diagResp.recommendedFixC).toContain("MsgSendPulse");

    // Capture trace
    const traceResp = (await (
      await fetch(`${baseUrl}/api/trace/capture`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ durationMs: 500 })
      })
    ).json()) as { ok: boolean; trace: { type: string } };
    expect(traceResp.ok).toBe(true);
    expect(traceResp.trace.type).toBe("trace_summary");

    // Clear fault and verify recovery
    const clearResp = (await (
      await fetch(`${baseUrl}/api/fault/clear`, { method: "POST" })
    ).json()) as { ok: boolean };
    expect(clearResp.ok).toBe(true);

    const postClear = (await (await fetch(`${baseUrl}/api/anomalies`)).json()) as {
      anomalies: unknown[];
      deadlocks: unknown[];
    };
    expect(postClear.deadlocks).toHaveLength(0);
    expect(postClear.anomalies).toHaveLength(0);

    // APS & Recordings & Mode switch to replay
    const apsResp = (await (await fetch(`${baseUrl}/api/aps`)).json()) as {
      apsEnabled: boolean;
      partitions: unknown[];
      processCpu: unknown[];
    };
    expect(apsResp.apsEnabled).toBe(true);
    expect(apsResp.partitions).toHaveLength(4);
    expect(apsResp.processCpu.length).toBeGreaterThanOrEqual(6);

    const recsResp = (await (await fetch(`${baseUrl}/api/recordings`)).json()) as {
      files: string[];
    };
    expect(recsResp.files.length).toBeGreaterThanOrEqual(3);

    const modeResp = (await (
      await fetch(`${baseUrl}/api/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "replay", replayFile: "qnx8_prio_inversion.qnxlens.ndjson" })
      })
    ).json()) as { ok: boolean; connection: { mode: string; replayFile: string } };
    expect(modeResp.ok).toBe(true);
    expect(modeResp.connection.mode).toBe("replay");
    expect(modeResp.connection.replayFile).toBe("qnx8_prio_inversion.qnxlens.ndjson");
  });
});

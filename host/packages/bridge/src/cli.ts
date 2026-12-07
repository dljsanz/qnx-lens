#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import {
  DiagnosisResult,
  EnrichedTelemetry,
  SnapshotMessage,
  TraceSummaryMessage
} from "@qnx-lens/shared";
import { diagnoseDeterministic } from "./anomalyRules.js";
import { TelemetryAnalyzer } from "./graphEngine.js";
import { buildIncidentReport } from "./incidentReport.js";
import { exportToPerfettoTrace } from "./perfettoExport.js";
import {
  getRecordingsDir,
  ParsedRecording,
  parseNdjsonContent,
  readRecordingFile
} from "./recorder.js";
import { captureFromTcpTarget } from "./targetProbe.js";

interface CliFlags {
  bridge?: string;
  target?: string;
  file?: string;
  duration?: string;
  in?: string;
  out?: string;
  report?: string;
  p99ThresholdUs?: number;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): { command: string; flags: CliFlags; positionals: string[] } {
  const flags: CliFlags = { json: false, help: false };
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--bridge" && i + 1 < argv.length) {
      flags.bridge = argv[++i];
    } else if (arg.startsWith("--bridge=")) {
      flags.bridge = arg.slice("--bridge=".length);
    } else if (arg === "--target" && i + 1 < argv.length) {
      flags.target = argv[++i];
    } else if (arg.startsWith("--target=")) {
      flags.target = arg.slice("--target=".length);
    } else if (arg === "--file" && i + 1 < argv.length) {
      flags.file = argv[++i];
    } else if (arg.startsWith("--file=")) {
      flags.file = arg.slice("--file=".length);
    } else if (arg === "--duration" && i + 1 < argv.length) {
      flags.duration = argv[++i];
    } else if (arg.startsWith("--duration=")) {
      flags.duration = arg.slice("--duration=".length);
    } else if (arg === "--in" && i + 1 < argv.length) {
      flags.in = argv[++i];
    } else if (arg.startsWith("--in=")) {
      flags.in = arg.slice("--in=".length);
    } else if (arg === "--out" && i + 1 < argv.length) {
      flags.out = argv[++i];
    } else if (arg.startsWith("--out=")) {
      flags.out = arg.slice("--out=".length);
    } else if (arg === "--report" && i + 1 < argv.length) {
      flags.report = argv[++i];
    } else if (arg.startsWith("--report=")) {
      flags.report = arg.slice("--report=".length);
    } else if (arg === "--p99-threshold-us" && i + 1 < argv.length) {
      flags.p99ThresholdUs = Number(argv[++i]);
    } else if (arg.startsWith("--p99-threshold-us=")) {
      flags.p99ThresholdUs = Number(arg.slice("--p99-threshold-us=".length));
    } else if (!arg.startsWith("-")) {
      positionals.push(arg);
    }
  }

  const command = flags.help ? "help" : positionals[0] ?? "help";
  return { command, flags, positionals: positionals.slice(1) };
}

function parseHostPort(raw: string): { host: string; port: number } {
  const idx = raw.lastIndexOf(":");
  if (idx === -1) {
    return { host: raw.trim(), port: 9876 };
  }
  const host = raw.slice(0, idx).trim() || "127.0.0.1";
  const port = Number(raw.slice(idx + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid target port in '${raw}'`);
  }
  return { host, port };
}

function parseDurationMs(raw?: string, fallbackMs = 5000): number {
  if (!raw) return fallbackMs;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.endsWith("ms")) {
    const val = Number(trimmed.slice(0, -2));
    if (Number.isFinite(val) && val > 0) return Math.round(val);
  } else if (trimmed.endsWith("s")) {
    const val = Number(trimmed.slice(0, -1));
    if (Number.isFinite(val) && val > 0) return Math.round(val * 1000);
  } else {
    const val = Number(trimmed);
    if (Number.isFinite(val) && val > 0) return Math.round(val * 1000);
  }
  throw new Error(`Invalid duration '${raw}'. Use e.g. 5s or 2500ms.`);
}

function loadRecordingFlexible(fileArg: string): ParsedRecording {
  const resolved = path.resolve(fileArg);
  if (fs.existsSync(resolved)) {
    const content = fs.readFileSync(resolved, "utf8");
    return parseNdjsonContent(content, path.basename(resolved));
  }
  return readRecordingFile(fileArg, getRecordingsDir());
}

function severityRank(t: EnrichedTelemetry): number {
  if (t.graph.deadlocks.length > 0) return 3;
  if (t.anomalies.some((a) => a.severity === "critical")) return 3;
  if (t.anomalies.some((a) => a.severity === "warning")) return 2;
  if (t.anomalies.length > 0) return 1;
  return 0;
}

function analyzeRecordingFrames(parsed: ParsedRecording, preferWorst: boolean): EnrichedTelemetry {
  if (parsed.snapshots.length === 0) {
    throw new Error(`Recording '${parsed.file}' contains 0 valid snapshot frames.`);
  }
  const analyzer = new TelemetryAnalyzer();
  const latestTrace = parsed.traces[0] ?? null;
  const frames: EnrichedTelemetry[] = parsed.snapshots.map((snap) => {
    const res = analyzer.ingest(snap);
    return {
      snapshot: snap,
      connection: {
        mode: "replay",
        connected: true,
        targetAddr: `replay://${parsed.file}`,
        recording: false,
        recordedFrames: parsed.snapshots.length,
        replayFile: parsed.file
      },
      graph: {
        nodes: res.nodes,
        edges: res.edges,
        deadlocks: res.deadlocks
      },
      piEvents: res.piEvents,
      anomalies: res.anomalies,
      jitterHistory: res.jitterHistory,
      latestTrace
    };
  });

  if (!preferWorst) {
    return frames[frames.length - 1]!;
  }

  let selected = frames[0]!;
  for (const frame of frames) {
    const rankDiff = severityRank(frame) - severityRank(selected);
    if (
      rankDiff > 0 ||
      (rankDiff === 0 &&
        frame.snapshot.rig_metrics.brake_p99_us > selected.snapshot.rig_metrics.brake_p99_us)
    ) {
      selected = frame;
    }
  }
  return selected;
}

async function fetchTelemetryFromSource(
  flags: CliFlags,
  preferWorst: boolean
): Promise<{ telemetry: EnrichedTelemetry; source: string }> {
  if (flags.file) {
    const parsed = loadRecordingFlexible(flags.file);
    return {
      telemetry: analyzeRecordingFrames(parsed, preferWorst),
      source: `file:${parsed.file}`
    };
  }

  if (flags.target) {
    const { host, port } = parseHostPort(flags.target);
    const { snapshots, traces } = await captureFromTcpTarget(host, port, {
      maxSnapshots: 1,
      durationMs: 3500
    });
    const analyzer = new TelemetryAnalyzer();
    const snap = snapshots[0]!;
    const res = analyzer.ingest(snap);
    return {
      telemetry: {
        snapshot: snap,
        connection: {
          mode: "live",
          connected: true,
          targetAddr: `${host}:${port}`,
          recording: false,
          recordedFrames: 0
        },
        graph: {
          nodes: res.nodes,
          edges: res.edges,
          deadlocks: res.deadlocks
        },
        piEvents: res.piEvents,
        anomalies: res.anomalies,
        jitterHistory: res.jitterHistory,
        latestTrace: traces[0] ?? null
      },
      source: `tcp://${host}:${port}`
    };
  }

  const bridgeUrl = (flags.bridge ?? process.env.QNX_LENS_BRIDGE_URL ?? "http://127.0.0.1:4173").replace(/\/+$/, "");
  const resp = await fetch(`${bridgeUrl}/api/state`, { signal: AbortSignal.timeout(4000) });
  if (!resp.ok) {
    throw new Error(`Bridge ${bridgeUrl}/api/state returned HTTP ${resp.status}`);
  }
  const telemetry = (await resp.json()) as EnrichedTelemetry;
  return { telemetry, source: bridgeUrl };
}

function printHelp(): void {
  const help = [
    "qnx-lens — QNX OS 8.0 Microkernel Observability & CI Doctor CLI",
    "",
    "USAGE:",
    "  qnx-lens <command> [options]",
    "",
    "COMMANDS:",
    "  status           Print live or recorded QNX 8.0 system overview",
    "  doctor           Evaluate QNX 8.0 health with CI-ready exit codes (0/1/2/3)",
    "  record           Capture live snapshots into a .qnxlens.ndjson file",
    "  export-perfetto  Convert a .qnxlens.ndjson recording into Perfetto JSON",
    "  help             Show this help text",
    "",
    "OPTIONS:",
    "  --bridge <url>             Bridge HTTP URL (default: http://127.0.0.1:4173)",
    "  --target <host:port>       Direct QNX-Lens TCP agent address (e.g. 127.0.0.1:9876)",
    "  --file <path|recording>    Analyze a local .qnxlens.ndjson recording file",
    "  --duration <dur>           Capture window for 'record' (e.g. 10s or 3000ms)",
    "  --in <path|recording>      Input .qnxlens.ndjson file for 'export-perfetto'",
    "  --out <path>               Output file path for 'record' or 'export-perfetto'",
    "  --report <out.md>          Write Markdown incident report from 'doctor'",
    "  --p99-threshold-us <num>   Max acceptable brake p99 latency in us (default: 2000)",
    "  --json                     Emit machine-readable JSON output",
    "  -h, --help                 Show this help message",
    "",
    "DOCTOR EXIT CODES:",
    "  0  Healthy (0 anomalies, 0 deadlocks, brake p99 <= threshold)",
    "  1  Warning (warning anomalies or brake p99 > threshold)",
    "  2  Critical (IPC deadlock, priority inversion, or critical RT fault)",
    "  3  Connection, file, or argument error"
  ].join("\n");
  console.log(help);
}

async function cmdStatus(flags: CliFlags): Promise<number> {
  const { telemetry, source } = await fetchTelemetryFromSource(flags, false);
  const { snapshot, graph, piEvents, anomalies } = telemetry;
  const totalThreads = snapshot.processes.reduce((sum, p) => sum + p.threads.length, 0);

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          source,
          host: snapshot.host,
          seq: snapshot.seq,
          activeFault: snapshot.rig_metrics.active_fault,
          rigMetrics: snapshot.rig_metrics,
          processCount: snapshot.processes.length,
          threadCount: totalThreads,
          deadlockCount: graph.deadlocks.length,
          piBoostCount: piEvents.length,
          anomalyCount: anomalies.length,
          anomalies,
          piEvents
        },
        null,
        2
      )
    );
    return 0;
  }

  console.log(`QNX-Lens Status (${source})`);
  console.log("─────────────────────────────────────────────────────────────");
  console.log(
    `Kernel       : ${snapshot.host.kernel} | QNX ${snapshot.host.qnx_ver} (${snapshot.host.arch}, ${snapshot.host.cpus} CPUs)`
  );
  console.log(
    `Mode / Scope : ${snapshot.host.source_mode} | procfs=${snapshot.host.procfs_scope} | APS=${snapshot.host.aps_enabled ? "enabled" : "POSIX RT"}`
  );
  console.log(
    `Workload     : ${snapshot.processes.length} processes, ${totalThreads} threads | Active fault: ${snapshot.rig_metrics.active_fault}`
  );
  console.log(
    `Safety Brake : ${snapshot.rig_metrics.brake_loop_hz} Hz | last=${snapshot.rig_metrics.brake_last_latency_us} us | p99=${snapshot.rig_metrics.brake_p99_us} us | misses=${snapshot.rig_metrics.deadline_misses}`
  );
  console.log(
    `Diagnostics  : deadlocks=${graph.deadlocks.length} | PI boosts=${piEvents.length} | anomalies=${anomalies.length}`
  );
  if (piEvents.length > 0) {
    for (const pi of piEvents) {
      console.log(
        `  [PI] ${pi.processName}:tid${pi.tid} ${pi.basePrio} -> ${pi.effectivePrio} (+${pi.boostDelta}${pi.causedByName ? ` via ${pi.causedByName}` : ""})`
      );
    }
  }
  if (anomalies.length > 0) {
    for (const a of anomalies) {
      console.log(`  [${a.severity.toUpperCase()}] ${a.kind}: ${a.title}`);
    }
  }
  return 0;
}

async function cmdDoctor(flags: CliFlags): Promise<number> {
  const thresholdUs =
    flags.p99ThresholdUs !== undefined && Number.isFinite(flags.p99ThresholdUs) && flags.p99ThresholdUs > 0
      ? flags.p99ThresholdUs
      : 2000;

  const { telemetry, source } = await fetchTelemetryFromSource(flags, true);
  const { snapshot, graph, piEvents, anomalies } = telemetry;
  const diagnosis: DiagnosisResult = diagnoseDeterministic(telemetry);

  const hasDeadlock = graph.deadlocks.length > 0 || anomalies.some((a) => a.kind === "IPC_DEADLOCK");
  const hasPrioInv = anomalies.some((a) => a.kind === "PRIORITY_INVERSION");
  const hasCritical = hasDeadlock || hasPrioInv || anomalies.some((a) => a.severity === "critical");
  const p99Exceeded = snapshot.rig_metrics.brake_p99_us > thresholdUs;
  const apsBankrupt = snapshot.aps.some((p) => p.bankruptcies > 0);
  const hasWarning =
    !hasCritical &&
    (anomalies.some((a) => a.severity === "warning") || p99Exceeded || apsBankrupt);

  const status = hasCritical ? "critical" : hasWarning ? "warning" : "healthy";
  const exitCode = hasCritical ? 2 : hasWarning ? 1 : 0;

  let reportPath: string | undefined;
  if (flags.report) {
    const incident = buildIncidentReport(telemetry, diagnosis, {
      trace: telemetry.latestTrace
    });
    reportPath = path.resolve(flags.report);
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, incident.markdown, "utf8");
  }

  const report = {
    status,
    exitCode,
    source,
    p99ThresholdUs: thresholdUs,
    checks: {
      deadlocks: graph.deadlocks.length,
      priorityInversions: anomalies.filter((a) => a.kind === "PRIORITY_INVERSION").length,
      piBoosts: piEvents.length,
      apsSaturations: anomalies.filter((a) => a.kind === "APS_SATURATION").length,
      apsBankruptcies: snapshot.aps.reduce((s, p) => s + p.bankruptcies, 0),
      deadlineMisses: snapshot.rig_metrics.deadline_misses,
      brakeP99Us: snapshot.rig_metrics.brake_p99_us,
      brakeP99WithinThreshold: !p99Exceeded
    },
    anomalies,
    evidenceRefs: diagnosis.evidenceRefs ?? [],
    fixPatches: diagnosis.fixPatches ?? [],
    diagnosis,
    ...(reportPath ? { reportPath } : {})
  };

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return exitCode;
  }

  const badge = status === "healthy" ? "PASS" : status === "warning" ? "WARN" : "CRITICAL";
  console.log(`QNX-Lens Doctor [${badge}] (${source})`);
  console.log("─────────────────────────────────────────────────────────────");
  console.log(`Headline   : ${diagnosis.headline}`);
  console.log(
    `RT Metrics : brake_p99=${snapshot.rig_metrics.brake_p99_us} us (threshold=${thresholdUs} us) | loop=${snapshot.rig_metrics.brake_loop_hz} Hz | misses=${snapshot.rig_metrics.deadline_misses}`
  );
  console.log(
    `Checks     : deadlocks=${report.checks.deadlocks} | prio_inversions=${report.checks.priorityInversions} | PI_boosts=${report.checks.piBoosts} | aps_bankruptcies=${report.checks.apsBankruptcies}`
  );
  console.log(`Root Cause : ${diagnosis.rootCause}`);
  if (anomalies.length > 0 || p99Exceeded) {
    console.log("Remediation (C):");
    console.log(diagnosis.recommendedFixC);
  }
  if (reportPath) {
    console.log(`Incident Report written -> ${reportPath}`);
  }
  return exitCode;
}

async function captureFromBridge(
  bridgeUrl: string,
  durationMs: number
): Promise<{ snapshots: SnapshotMessage[]; traces: TraceSummaryMessage[] }> {
  const cleanUrl = bridgeUrl.replace(/\/+$/, "");
  const wsUrl = cleanUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:") + "/ws";
  const snapshots: SnapshotMessage[] = [];
  const traces: TraceSummaryMessage[] = [];
  const seenTraceIds = new Set<string>();

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.close();
          resolve();
        }
      }, durationMs);

      ws.on("message", (data) => {
        try {
          const msg = JSON.parse(data.toString()) as EnrichedTelemetry;
          if (msg.snapshot?.type === "snapshot") {
            snapshots.push(msg.snapshot);
          }
          if (msg.latestTrace && !seenTraceIds.has(msg.latestTrace.id)) {
            seenTraceIds.add(msg.latestTrace.id);
            traces.push(msg.latestTrace);
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          ws.close();
          reject(err);
        }
      });
    });
  } catch {
    // Fallback to HTTP /api/state polling if WS fails
    const endAt = Date.now() + durationMs;
    while (Date.now() < endAt) {
      const resp = await fetch(`${cleanUrl}/api/state`, { signal: AbortSignal.timeout(2000) });
      if (!resp.ok) {
        throw new Error(`Bridge ${cleanUrl}/api/state returned HTTP ${resp.status}`);
      }
      const msg = (await resp.json()) as EnrichedTelemetry;
      if (msg.snapshot?.type === "snapshot") snapshots.push(msg.snapshot);
      if (msg.latestTrace && !seenTraceIds.has(msg.latestTrace.id)) {
        seenTraceIds.add(msg.latestTrace.id);
        traces.push(msg.latestTrace);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  if (snapshots.length === 0) {
    throw new Error(`Captured 0 snapshots from ${cleanUrl} during ${durationMs}ms`);
  }
  return { snapshots, traces };
}

async function cmdRecord(flags: CliFlags): Promise<number> {
  if (!flags.out) {
    throw new Error("Missing required --out <file.qnxlens.ndjson> argument.");
  }
  const durationMs = parseDurationMs(flags.duration, 5000);
  const outPath = path.resolve(flags.out);

  const captured = flags.target
    ? await (() => {
        const { host, port } = parseHostPort(flags.target);
        return captureFromTcpTarget(host, port, { durationMs });
      })()
    : await captureFromBridge(
        flags.bridge ?? process.env.QNX_LENS_BRIDGE_URL ?? "http://127.0.0.1:4173",
        durationMs
      );

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const lines = [
    ...captured.snapshots.map((s) => JSON.stringify(s)),
    ...captured.traces.map((t) => JSON.stringify(t))
  ];
  fs.writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          out: outPath,
          durationMs,
          frames: captured.snapshots.length,
          traces: captured.traces.length
        },
        null,
        2
      )
    );
  } else {
    console.log(
      `Recorded ${captured.snapshots.length} snapshots (+ ${captured.traces.length} traces) over ${durationMs}ms -> ${outPath}`
    );
  }
  return 0;
}

async function cmdExportPerfetto(flags: CliFlags): Promise<number> {
  const inputArg = flags.in ?? flags.file;
  if (!inputArg) {
    throw new Error("Missing required --in <input.qnxlens.ndjson> argument.");
  }
  if (!flags.out) {
    throw new Error("Missing required --out <output.perfetto.json> argument.");
  }

  const parsed = loadRecordingFlexible(inputArg);
  if (parsed.snapshots.length === 0) {
    throw new Error(`Input '${inputArg}' contains 0 valid snapshot frames.`);
  }

  const doc = exportToPerfettoTrace(parsed.snapshots, parsed.traces);
  const outPath = path.resolve(flags.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(doc, null, 2), "utf8");

  const procCount = doc.traceEvents.filter((e) => e.ph === "M" && e.name === "process_name").length;
  const threadCount = doc.traceEvents.filter((e) => e.ph === "M" && e.name === "thread_name").length;

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          input: parsed.file,
          out: outPath,
          frames: parsed.snapshots.length,
          processes: procCount,
          threads: threadCount,
          events: doc.traceEvents.length,
          viewerUrl: "https://ui.perfetto.dev"
        },
        null,
        2
      )
    );
  } else {
    console.log(
      `Exported Perfetto trace: ${parsed.snapshots.length} frames, ${procCount} processes, ${threadCount} threads, ${doc.traceEvents.length} events -> ${outPath}`
    );
    console.log("Open in Chrome/Perfetto UI: https://ui.perfetto.dev");
  }
  return 0;
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (command === "help") {
    printHelp();
    process.exit(0);
  }

  try {
    let code: number;
    switch (command) {
      case "status":
        code = await cmdStatus(flags);
        break;
      case "doctor":
        code = await cmdDoctor(flags);
        break;
      case "record":
        code = await cmdRecord(flags);
        break;
      case "export-perfetto":
        code = await cmdExportPerfetto(flags);
        break;
      default:
        console.error(`Unknown command: '${command}'. Run 'qnx-lens --help' for usage.`);
        code = 3;
        break;
    }
    process.exit(code);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (flags.json) {
      console.log(JSON.stringify({ ok: false, exitCode: 3, error: message }, null, 2));
    } else {
      console.error(`[qnx-lens] Error: ${message}`);
    }
    process.exit(3);
  }
}

await main();

import { pathToFileURL } from "node:url";
import { createBridgeServer } from "./server.js";

export { createBridgeServer, type BridgeServerHandle, type BridgeServerOptions } from "./server.js";
export {
  TcpQnxAdapter,
  MockQnxAdapter,
  ReplayQnxAdapter,
  type TargetAdapter,
  type TargetMode
} from "./adapters.js";
export {
  analyzeSnapshot,
  findDeadlockSccs,
  TelemetryAnalyzer,
  type GraphAnalysisResult,
  type PreviousFrameContext
} from "./graphEngine.js";
export { buildEvidenceRefs, diagnoseDeterministic } from "./anomalyRules.js";
export { diagnoseTelemetry, tryMergeLlmJson } from "./aiCopilot.js";
export { buildFixPatches, buildPatchFromRecipe, createUnifiedDiff, getRepoRoot } from "./fixPatches.js";
export { buildIncidentReport } from "./incidentReport.js";
export { exportToPerfettoTrace } from "./perfettoExport.js";
export { probeQnxTarget, captureFromTcpTarget } from "./targetProbe.js";
export {
  SessionRecorder,
  getRecordingsDir,
  listRecordings,
  parseNdjsonContent,
  readRecordingFile,
  type ParsedRecording
} from "./recorder.js";

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const handle = await createBridgeServer();
  const mode = process.env.QNX_LENS_MODE ?? "mock";
  console.log(
    `[qnx-lens/bridge] Listening on http://${handle.host}:${handle.port} (WS ws://${handle.host}:${handle.port}/ws | mode=${mode})`
  );

  const shutdown = async () => {
    console.log("[qnx-lens/bridge] Shutting down...");
    await handle.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

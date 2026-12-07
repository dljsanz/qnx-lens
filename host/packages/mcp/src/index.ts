#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { QnxBridgeClient } from "./client.js";
import { createQnxLensMcpServer } from "./tools.js";

export {
  BridgeClientError,
  DEFAULT_BRIDGE_URL,
  DEFAULT_TIMEOUT_MS,
  QnxBridgeClient,
  type AnomaliesResponse,
  type ApsProcessCpuEntry,
  type ApsResponse,
  type BridgeClientOptions,
  type BridgeErrorCode,
  type FaultActionResponse,
  type HealthResponse,
  type IncidentReportRequest,
  type RecordingsResponse,
  type TraceCaptureResponse
} from "./client.js";

export {
  ChaosScenarioSchema,
  TOOL_NAMES,
  createQnxLensMcpServer,
  registerQnxTools,
  resolveSafeSavePath,
  type ChaosScenario,
  type QnxToolName,
  type RegisterToolsOptions
} from "./tools.js";

function logStderr(message: string): void {
  process.stderr.write(`[qnx-lens-mcp] ${message}\n`);
}

export async function startStdioServer(baseUrl?: string): Promise<void> {
  const client = new QnxBridgeClient(baseUrl ? { baseUrl } : {});
  const server = createQnxLensMcpServer(client);
  const transport = new StdioServerTransport();

  const shutdown = async (signal: string) => {
    logStderr(`Received ${signal}; shutting down stdio MCP server.`);
    try {
      await server.close();
    } catch (err) {
      logStderr(`Error during shutdown: ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await server.connect(transport);
  logStderr(`Connected over stdio (bridge=${client.baseUrl})`);
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  startStdioServer().catch((err) => {
    logStderr(`Fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  });
}

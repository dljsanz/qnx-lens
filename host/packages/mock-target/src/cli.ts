import { startTcpServer } from "./simTarget.js";

const port = Number(process.env.PORT ?? process.env.QNX_MOCK_PORT ?? 9876);
const host = process.env.HOST ?? "127.0.0.1";
const intervalMs = Number(process.env.INTERVAL_MS ?? 250);

const handle = await startTcpServer(port, host, { intervalMs });
console.log(`[qnx-lens/mock-target] QNX 8.0 NDJSON simulator listening on tcp://${handle.host}:${handle.port} (interval=${intervalMs}ms)`);

const shutdown = async () => {
  console.log("[qnx-lens/mock-target] Shutting down...");
  await handle.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

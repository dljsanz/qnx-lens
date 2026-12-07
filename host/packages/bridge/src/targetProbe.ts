import net from "node:net";
import {
  SnapshotMessage,
  SnapshotMessageSchema,
  TargetProbeResult,
  TraceSummaryMessage,
  TraceSummaryMessageSchema
} from "@qnx-lens/shared";

/**
 * Probes a QNX-Lens TCP NDJSON endpoint (`host:port`) by opening a real socket,
 * measuring TCP connect RTT, and waiting up to `timeoutMs` for the first valid
 * v1 `SnapshotMessage` NDJSON line. Never throws on connection failure/timeout.
 */
export async function probeQnxTarget(
  host: string,
  port: number,
  timeoutMs = 2500
): Promise<TargetProbeResult> {
  const cleanHost = host.trim();
  const clampedTimeout = Math.min(10000, Math.max(200, Math.round(timeoutMs)));

  if (!cleanHost || !Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      reachable: false,
      host: cleanHost,
      port,
      protocolVerified: false,
      error: "Invalid host or port (port must be an integer between 1 and 65535)"
    };
  }

  const startMs = Date.now();

  return new Promise<TargetProbeResult>((resolve) => {
    let settled = false;
    let reachable = false;
    let rttMs: number | undefined;
    let buf = "";

    const socket = net.createConnection({ host: cleanHost, port });
    socket.setEncoding("utf8");

    const finish = (result: TargetProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        reachable,
        host: cleanHost,
        port,
        ...(rttMs !== undefined ? { rttMs } : {}),
        protocolVerified: false,
        error: reachable
          ? `Connected to ${cleanHost}:${port} but no valid QNX-Lens v1 snapshot arrived within ${clampedTimeout}ms`
          : `Connection to ${cleanHost}:${port} timed out after ${clampedTimeout}ms`
      });
    }, clampedTimeout);

    socket.on("connect", () => {
      reachable = true;
      rttMs = Math.max(1, Date.now() - startMs);
    });

    socket.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length > 0) {
          try {
            const raw = JSON.parse(line) as { type?: string };
            if (raw.type === "snapshot") {
              const parsed = SnapshotMessageSchema.safeParse(raw);
              if (parsed.success) {
                finish({
                  ok: true,
                  reachable: true,
                  host: cleanHost,
                  port,
                  rttMs: rttMs ?? Math.max(1, Date.now() - startMs),
                  protocolVerified: true,
                  hostInfo: parsed.data.host,
                  processCount: parsed.data.processes.length
                });
                return;
              }
            }
          } catch {
            // Keep scanning subsequent lines until timeout
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    socket.on("error", (err) => {
      finish({
        ok: false,
        reachable,
        host: cleanHost,
        port,
        ...(rttMs !== undefined ? { rttMs } : {}),
        protocolVerified: false,
        error: err instanceof Error ? err.message : String(err)
      });
    });

    socket.on("close", () => {
      finish({
        ok: false,
        reachable,
        host: cleanHost,
        port,
        ...(rttMs !== undefined ? { rttMs } : {}),
        protocolVerified: false,
        error: reachable
          ? `Connection closed by ${cleanHost}:${port} before receiving a valid snapshot`
          : `Unable to connect to ${cleanHost}:${port}`
      });
    });
  });
}

/**
 * Captures snapshots (and any trace summaries) directly from a QNX-Lens TCP NDJSON
 * target for a fixed duration or until `maxSnapshots` is reached.
 */
export async function captureFromTcpTarget(
  host: string,
  port: number,
  options: { durationMs?: number; maxSnapshots?: number; connectTimeoutMs?: number } = {}
): Promise<{ snapshots: SnapshotMessage[]; traces: TraceSummaryMessage[] }> {
  const durationMs = options.durationMs ?? 2500;
  const maxSnapshots = options.maxSnapshots;
  const connectTimeoutMs = options.connectTimeoutMs ?? 3000;

  return new Promise((resolve, reject) => {
    const snapshots: SnapshotMessage[] = [];
    const traces: TraceSummaryMessage[] = [];
    let settled = false;
    let connected = false;
    let buf = "";

    const socket = net.createConnection({ host, port });
    socket.setEncoding("utf8");

    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(durationTimer);
      socket.removeAllListeners();
      socket.destroy();
      if (err) {
        reject(err);
      } else {
        resolve({ snapshots, traces });
      }
    };

    const connectTimer = setTimeout(() => {
      if (!connected) {
        done(new Error(`Timed out connecting to TCP target ${host}:${port}`));
      }
    }, connectTimeoutMs);

    const durationTimer = setTimeout(() => {
      if (snapshots.length === 0) {
        done(new Error(`No valid QNX-Lens snapshots received from ${host}:${port}`));
      } else {
        done();
      }
    }, durationMs);

    socket.on("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
    });

    socket.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length > 0) {
          try {
            const raw = JSON.parse(line) as { type?: string };
            if (raw.type === "snapshot") {
              const parsed = SnapshotMessageSchema.safeParse(raw);
              if (parsed.success) {
                snapshots.push(parsed.data);
                if (maxSnapshots !== undefined && snapshots.length >= maxSnapshots) {
                  done();
                  return;
                }
              }
            } else if (raw.type === "trace_summary") {
              const parsed = TraceSummaryMessageSchema.safeParse(raw);
              if (parsed.success) traces.push(parsed.data);
            }
          } catch {
            // ignore non-JSON line
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    socket.on("error", (err) => {
      if (snapshots.length > 0) {
        done();
      } else {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    });

    socket.on("close", () => {
      if (snapshots.length > 0) {
        done();
      } else {
        done(new Error(`Connection closed by ${host}:${port} with 0 snapshots received`));
      }
    });
  });
}

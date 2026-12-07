import type {
  ApsPartition,
  AnomalyItem,
  CommandAckMessage,
  DeadlockCycle,
  DiagnosisResult,
  EnrichedTelemetry,
  FaultScenario,
  IncidentReport,
  PriorityInheritanceEvent,
  ProcessRole,
  TraceSummaryMessage
} from "@qnx-lens/shared";

export const DEFAULT_BRIDGE_URL = "http://127.0.0.1:4173";
export const DEFAULT_TIMEOUT_MS = 10_000;

export type BridgeErrorCode =
  | "BRIDGE_UNREACHABLE"
  | "BRIDGE_TIMEOUT"
  | "BRIDGE_HTTP_ERROR"
  | "BRIDGE_INVALID_RESPONSE";

export class BridgeClientError extends Error {
  readonly code: BridgeErrorCode;
  readonly url: string;
  readonly status?: number;

  constructor(
    code: BridgeErrorCode,
    message: string,
    url: string,
    status?: number,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "BridgeClientError";
    this.code = code;
    this.url = url;
    this.status = status;
  }
}

export interface HealthResponse {
  ok: boolean;
  mode: "live" | "mock" | "replay" | string;
  connected: boolean;
  uptimeMs: number;
}

export interface AnomaliesResponse {
  anomalies: AnomalyItem[];
  deadlocks: DeadlockCycle[];
  piEvents: PriorityInheritanceEvent[];
}

export interface ApsProcessCpuEntry {
  pid: number;
  name: string;
  role?: ProcessRole;
  cpuPct: number;
  apsPartitionId?: number;
}

export interface ApsResponse {
  apsEnabled: boolean;
  partitions: ApsPartition[];
  processCpu: ApsProcessCpuEntry[];
}

export interface FaultActionResponse {
  ok: boolean;
  ack?: CommandAckMessage;
  message?: string;
}

export interface TraceCaptureResponse {
  ok: boolean;
  trace: TraceSummaryMessage;
}

export interface RecordingsResponse {
  files: string[];
}

export interface IncidentReportRequest {
  historyIndex?: number;
  question?: string;
}

export interface BridgeClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class QnxBridgeClient {
  readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BridgeClientOptions = {}) {
    const rawUrl = options.baseUrl ?? process.env.QNX_LENS_BRIDGE_URL ?? DEFAULT_BRIDGE_URL;
    this.baseUrl = rawUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getHealth(): Promise<HealthResponse> {
    return this.request<HealthResponse>("GET", "/api/health");
  }

  async getState(): Promise<EnrichedTelemetry> {
    return this.request<EnrichedTelemetry>("GET", "/api/state");
  }

  async getAnomalies(): Promise<AnomaliesResponse> {
    return this.request<AnomaliesResponse>("GET", "/api/anomalies");
  }

  async getAps(): Promise<ApsResponse> {
    return this.request<ApsResponse>("GET", "/api/aps");
  }

  async getLatestTrace(): Promise<TraceSummaryMessage | null> {
    return this.request<TraceSummaryMessage | null>("GET", "/api/trace/latest");
  }

  async getRecordings(): Promise<RecordingsResponse> {
    return this.request<RecordingsResponse>("GET", "/api/recordings");
  }

  async injectFault(scenario: FaultScenario, delayMs?: number): Promise<FaultActionResponse> {
    const body: { scenario: FaultScenario; delayMs?: number } = { scenario };
    if (delayMs !== undefined) {
      body.delayMs = delayMs;
    }
    return this.request<FaultActionResponse>("POST", "/api/fault", body);
  }

  async clearFault(): Promise<FaultActionResponse> {
    return this.request<FaultActionResponse>("POST", "/api/fault/clear", {});
  }

  async captureTrace(durationMs?: number): Promise<TraceCaptureResponse> {
    const body = durationMs !== undefined ? { durationMs } : {};
    const requestTimeoutMs = Math.max(this.timeoutMs, (durationMs ?? 1000) + 5000);
    return this.request<TraceCaptureResponse>("POST", "/api/trace/capture", body, requestTimeoutMs);
  }

  async diagnose(question?: string): Promise<DiagnosisResult> {
    const body = question ? { question } : {};
    return this.request<DiagnosisResult>("POST", "/api/diagnose", body);
  }

  async incidentReport(options: IncidentReportRequest = {}): Promise<IncidentReport> {
    const body: IncidentReportRequest = {};
    if (options.historyIndex !== undefined) {
      body.historyIndex = options.historyIndex;
    }
    if (options.question) {
      body.question = options.question;
    }
    return this.request<IncidentReport>("POST", "/api/incident-report", body);
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    timeoutOverrideMs?: number
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const timeoutMs = timeoutOverrideMs ?? this.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === "AbortError") {
        throw new BridgeClientError(
          "BRIDGE_TIMEOUT",
          `QNX-Lens Bridge request timed out after ${timeoutMs}ms (${method} ${url}). Confirm the Bridge and QNX target are responsive.`,
          url,
          undefined,
          { cause: err }
        );
      }
      const detail = formatNetworkError(err);
      throw new BridgeClientError(
        "BRIDGE_UNREACHABLE",
        `Cannot reach QNX-Lens Bridge at ${this.baseUrl} (${detail}). Start the Bridge (e.g., 'npm run dev:mock', 'npm run dev:live', or 'npm run demo:replay') or set QNX_LENS_BRIDGE_URL.`,
        url,
        undefined,
        { cause: err }
      );
    } finally {
      clearTimeout(timer);
    }

    const rawText = await response.text();
    if (!response.ok) {
      let detail = response.statusText || `HTTP ${response.status}`;
      if (rawText) {
        try {
          const parsed = JSON.parse(rawText) as { error?: string; message?: string };
          detail = parsed.error ?? parsed.message ?? rawText.slice(0, 300);
        } catch {
          detail = rawText.slice(0, 300);
        }
      }
      throw new BridgeClientError(
        "BRIDGE_HTTP_ERROR",
        `QNX-Lens Bridge returned HTTP ${response.status} for ${method} ${path}: ${detail}`,
        url,
        response.status
      );
    }

    if (!rawText.trim()) {
      return null as T;
    }

    try {
      return JSON.parse(rawText) as T;
    } catch (err) {
      throw new BridgeClientError(
        "BRIDGE_INVALID_RESPONSE",
        `QNX-Lens Bridge returned invalid JSON for ${method} ${path}: ${rawText.slice(0, 200)}`,
        url,
        response.status,
        { cause: err }
      );
    }
  }
}

function formatNetworkError(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
  if (cause && typeof cause === "object") {
    if (cause.code && cause.message) {
      return `${cause.code}: ${cause.message}`;
    }
    if (cause.code) {
      return cause.code;
    }
    if (cause.message) {
      return cause.message;
    }
  }
  return err.message;
}

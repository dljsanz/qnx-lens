import type { IncidentReport } from "@qnx-lens/shared";

/** JSON fetch against the Bridge with readable error messages. */
export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {})
    }
  });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
    }
  }
  if (!res.ok) {
    const errMsg =
      data && typeof data === "object" && "error" in data
        ? String((data as Record<string, unknown>).error)
        : `HTTP ${res.status} ${res.statusText}`;
    throw new Error(errMsg);
  }
  return data as T;
}

export interface IncidentReportRequest {
  historyIndex?: number;
  question?: string;
}

function isIncidentReport(value: unknown): value is IncidentReport {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.markdown === "string" && typeof v.filename === "string";
}

export async function fetchIncidentReport(
  req: IncidentReportRequest
): Promise<IncidentReport> {
  const body: IncidentReportRequest = {};
  if (typeof req.historyIndex === "number" && Number.isFinite(req.historyIndex)) {
    body.historyIndex = req.historyIndex;
  }
  if (req.question && req.question.trim()) body.question = req.question.trim();

  const data = await fetchJson<unknown>("/api/incident-report", {
    method: "POST",
    body: JSON.stringify(body)
  });
  if (!isIncidentReport(data)) {
    throw new Error("Bridge returned an invalid incident report");
  }
  return data;
}

/** Sanitises a server-suggested file name so it is safe for `a.download`. */
export function safeFilename(name: string, fallback: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

export function downloadText(
  filename: string,
  content: string,
  mime = "text/markdown;charset=utf-8"
): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

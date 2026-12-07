import { useCallback, useEffect, useRef, useState } from "react";
import type { IncidentReport } from "@qnx-lens/shared";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Loader2
} from "lucide-react";
import { downloadText, fetchIncidentReport, safeFilename } from "../lib/api";
import { useCopy } from "../lib/clipboard";

interface IncidentReportPanelProps {
  /** Changes whenever a new diagnosis lands; invalidates the cached report. */
  diagnosisKey: string;
  /** History frame the diagnosis was computed for (undefined = live). */
  historyIndex?: number;
  question?: string;
}

type LoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; report: IncidentReport }
  | { status: "error"; message: string };

export function IncidentReportPanel({
  diagnosisKey,
  historyIndex,
  question
}: IncidentReportPanelProps) {
  const [load, setLoad] = useState<LoadState>({ status: "idle" });
  const [preview, setPreview] = useState(false);
  const { state: copyState, copy } = useCopy();
  const reqSeqRef = useRef(0);
  const inFlightRef = useRef<Promise<IncidentReport | null> | null>(null);

  const fetchReport = useCallback(async (): Promise<IncidentReport | null> => {
    const seq = ++reqSeqRef.current;
    setLoad({ status: "loading" });
    const p = fetchIncidentReport({ historyIndex, question })
      .then((report) => {
        if (seq === reqSeqRef.current) setLoad({ status: "ready", report });
        return report;
      })
      .catch((err: unknown) => {
        if (seq === reqSeqRef.current) {
          setLoad({
            status: "error",
            message: err instanceof Error ? err.message : String(err)
          });
        }
        return null;
      })
      .finally(() => {
        if (seq === reqSeqRef.current) inFlightRef.current = null;
      });
    inFlightRef.current = p;
    return p;
  }, [historyIndex, question]);

  // Prefetch so Copy runs inside the click's user activation window.
  useEffect(() => {
    void fetchReport();
    return () => {
      reqSeqRef.current++;
    };
  }, [diagnosisKey, fetchReport]);

  const ensureReport = useCallback(async () => {
    if (load.status === "ready") return load.report;
    if (inFlightRef.current) return inFlightRef.current;
    return fetchReport();
  }, [fetchReport, load]);

  const onCopy = async () => {
    const report = await ensureReport();
    if (report) await copy(report.markdown);
  };

  const onDownload = async () => {
    const report = await ensureReport();
    if (!report) return;
    downloadText(
      safeFilename(report.filename, `qnxlens-incident-${Date.now()}.md`),
      report.markdown
    );
  };

  const report = load.status === "ready" ? load.report : null;
  const loading = load.status === "loading";

  return (
    <div className="ir-panel">
      <div className="ir-bar">
        <div className="ir-meta">
          <FileText size={13} className="ir-icon" />
          <div className="ir-meta-text">
            <span className="ir-title">Incident report</span>
            <span className="ir-file mono" title={report?.filename}>
              {loading
                ? "Generating…"
                : report
                  ? report.filename
                  : load.status === "error"
                    ? "Unavailable"
                    : "Markdown"}
            </span>
          </div>
        </div>
        <div className="ir-actions">
          <button
            type="button"
            className={`cp-btn ${copyState === "copied" ? "is-ok" : ""} ${
              copyState === "failed" ? "is-err" : ""
            }`}
            onClick={() => void onCopy()}
            disabled={loading && !report}
            aria-live="polite"
          >
            {copyState === "copied" ? <Check size={12} /> : <Copy size={12} />}
            <span>
              {copyState === "copied"
                ? "Copied"
                : copyState === "failed"
                  ? "Copy failed"
                  : "Copy Markdown"}
            </span>
          </button>
          <button
            type="button"
            className="cp-btn cp-btn--primary"
            onClick={() => void onDownload()}
            disabled={loading && !report}
          >
            {loading ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
            <span>Download .md</span>
          </button>
        </div>
      </div>

      {load.status === "error" && (
        <div className="ir-error mono" role="alert">
          <AlertTriangle size={12} />
          <span>{load.message}</span>
          <button type="button" className="ir-retry" onClick={() => void fetchReport()}>
            Retry
          </button>
        </div>
      )}

      {report && (
        <>
          <button
            type="button"
            className="ir-preview-toggle"
            onClick={() => setPreview((v) => !v)}
            aria-expanded={preview}
          >
            {preview ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>Preview</span>
          </button>
          {preview && <pre className="ir-preview mono">{report.markdown}</pre>}
        </>
      )}
    </div>
  );
}

import { Fragment, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Maximize2, X } from "lucide-react";
import {
  initialLexState,
  tokenizeC,
  tokenizeCLine,
  type CLexState,
  type CToken
} from "../lib/cTokenizer";
import { parseUnifiedDiff, type DiffLine } from "../lib/unifiedDiff";
import { useCopy, type CopyState } from "../lib/clipboard";

function Tokens({ tokens }: { tokens: CToken[] }) {
  return (
    <>
      {tokens.map((t, i) =>
        t.kind === "plain" || t.kind === "ws" ? (
          <Fragment key={i}>{t.text}</Fragment>
        ) : (
          <span key={i} className={`tok tok-${t.kind}`}>
            {t.text}
          </span>
        )
      )}
    </>
  );
}

function CopyButton({
  state,
  label,
  onClick
}: {
  state: CopyState;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`cp-btn cp-btn--ghost ${state === "copied" ? "is-ok" : ""} ${
        state === "failed" ? "is-err" : ""
      }`}
      onClick={onClick}
      aria-live="polite"
    >
      {state === "copied" ? <Check size={12} /> : <Copy size={12} />}
      <span>
        {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}
      </span>
    </button>
  );
}

interface HighlightedLine extends DiffLine {
  tokens: CToken[] | null;
}

/** Tokenizes diff body lines, tracking old/new block-comment state separately. */
function highlightDiff(lines: DiffLine[], extra: ReadonlySet<string>): HighlightedLine[] {
  let oldState: CLexState = initialLexState();
  let newState: CLexState = initialLexState();
  return lines.map((l) => {
    if (l.kind === "hunk") {
      oldState = initialLexState();
      newState = initialLexState();
      return { ...l, tokens: null };
    }
    if (l.kind === "add") {
      const r = tokenizeCLine(l.text, newState, extra);
      newState = r.state;
      return { ...l, tokens: r.tokens };
    }
    if (l.kind === "del") {
      const r = tokenizeCLine(l.text, oldState, extra);
      oldState = r.state;
      return { ...l, tokens: r.tokens };
    }
    if (l.kind === "ctx") {
      const r = tokenizeCLine(l.text, newState, extra);
      newState = r.state;
      oldState = tokenizeCLine(l.text, oldState, extra).state;
      return { ...l, tokens: r.tokens };
    }
    return { ...l, tokens: null };
  });
}

function DiffTable({ lines }: { lines: HighlightedLine[] }) {
  return (
    <table className="dv-table">
      <tbody>
        {lines.map((l, i) => {
          if (l.kind === "hunk") {
            const m = /^(@@[^@]*@@)(.*)$/.exec(l.text);
            return (
              <tr key={i} className="dv-row dv-row--hunk">
                <td className="dv-gutter" colSpan={2} aria-hidden="true">
                  ⋯
                </td>
                <td className="dv-code" colSpan={2}>
                  <span className="dv-hunk-range">{m?.[1] ?? l.text}</span>
                  {m?.[2] && <span className="dv-hunk-ctx">{m[2]}</span>}
                </td>
              </tr>
            );
          }
          if (l.kind === "meta" || l.kind === "note") {
            return (
              <tr key={i} className="dv-row dv-row--note">
                <td className="dv-gutter" colSpan={2} />
                <td className="dv-code" colSpan={2}>
                  {l.text}
                </td>
              </tr>
            );
          }
          const sign = l.kind === "add" ? "+" : l.kind === "del" ? "−" : " ";
          return (
            <tr key={i} className={`dv-row dv-row--${l.kind}`}>
              <td className="dv-gutter dv-ln">{l.kind === "add" ? "" : l.oldNo}</td>
              <td className="dv-gutter dv-ln">{l.kind === "del" ? "" : l.newNo}</td>
              <td className="dv-sign" aria-hidden="true">
                {sign}
              </td>
              <td className="dv-code">
                {l.tokens ? <Tokens tokens={l.tokens} /> : l.text}
                {l.text.length === 0 && "\u200b"}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export interface DiffViewerProps {
  diff: string;
  /** Overrides the path parsed from the `+++ b/...` header. */
  file?: string;
  title?: string;
  qnxApis?: string[];
}

export function DiffViewer({ diff, file, title, qnxApis = [] }: DiffViewerProps) {
  const [expanded, setExpanded] = useState(false);
  const { state: copyState, copy } = useCopy();

  const extra = useMemo(() => new Set(qnxApis), [qnxApis]);
  const parsed = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const lines = useMemo(() => highlightDiff(parsed.lines, extra), [parsed, extra]);
  const path = file ?? parsed.newPath ?? parsed.oldPath ?? "patch.diff";

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  const header = (inModal: boolean) => (
    <div className="dv-head">
      <div className="dv-head-main">
        <span className="dv-path mono" title={path}>
          {path}
        </span>
        <span className="dv-stats mono" aria-label={`${parsed.additions} additions, ${parsed.deletions} deletions`}>
          <span className="dv-stat-add">+{parsed.additions}</span>
          <span className="dv-stat-del">−{parsed.deletions}</span>
        </span>
      </div>
      <div className="dv-head-actions">
        <CopyButton state={copyState} label="Copy diff" onClick={() => void copy(diff)} />
        {inModal ? (
          <button
            type="button"
            className="cp-btn cp-btn--icon"
            onClick={() => setExpanded(false)}
            aria-label="Close expanded diff"
            title="Close (Esc)"
          >
            <X size={13} />
          </button>
        ) : (
          <button
            type="button"
            className="cp-btn cp-btn--icon"
            onClick={() => setExpanded(true)}
            aria-label="Expand diff"
            title="Expand"
          >
            <Maximize2 size={12} />
          </button>
        )}
      </div>
    </div>
  );

  const apiChips =
    qnxApis.length > 0 ? (
      <div className="dv-apis">
        {qnxApis.map((api) => (
          <span key={api} className="dv-api mono">
            {api}
          </span>
        ))}
      </div>
    ) : null;

  return (
    <>
      <div className="dv">
        {header(false)}
        {apiChips}
        <div className="dv-scroll mono">
          <DiffTable lines={lines} />
        </div>
      </div>

      {expanded &&
        createPortal(
        <div
          className="dv-modal-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setExpanded(false);
          }}
        >
          <div className="dv dv--modal" role="dialog" aria-modal="true" aria-label={title ?? path}>
            {title && <div className="dv-modal-title">{title}</div>}
            {header(true)}
            {apiChips}
            <div className="dv-scroll dv-scroll--modal mono">
              <DiffTable lines={lines} />
            </div>
          </div>
        </div>,
          document.body
        )}
    </>
  );
}

/** Highlighted plain C block (fallback when no applyable patch is available). */
export function CCodeBlock({
  code,
  label = "Copy C",
  qnxApis = []
}: {
  code: string;
  label?: string;
  qnxApis?: string[];
}) {
  const { state, copy } = useCopy();
  const extra = useMemo(() => new Set(qnxApis), [qnxApis]);
  const lines = useMemo(() => tokenizeC(code.replace(/\s+$/, ""), extra), [code, extra]);

  return (
    <div className="dv">
      <div className="dv-head">
        <div className="dv-head-main">
          <span className="dv-path mono">Suggested change (C)</span>
        </div>
        <div className="dv-head-actions">
          <CopyButton state={state} label={label} onClick={() => void copy(code)} />
        </div>
      </div>
      <div className="dv-scroll mono">
        <table className="dv-table">
          <tbody>
            {lines.map((tokens, i) => (
              <tr key={i} className="dv-row dv-row--ctx">
                <td className="dv-gutter dv-ln">{i + 1}</td>
                <td className="dv-code dv-code--plain">
                  <Tokens tokens={tokens} />
                  {tokens.length === 0 && "\u200b"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

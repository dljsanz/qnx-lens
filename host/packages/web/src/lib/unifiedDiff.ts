/** Minimal unified-diff parser for rendering (not applying) patches. */

export type DiffLineKind = "add" | "del" | "ctx" | "hunk" | "meta" | "note";

export interface DiffLine {
  kind: DiffLineKind;
  /** Line content without the leading +/-/space marker. */
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface ParsedDiff {
  oldPath?: string;
  newPath?: string;
  lines: DiffLine[];
  additions: number;
  deletions: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function stripPrefix(path: string): string {
  const p = path.trim().split("\t")[0];
  if (p === "/dev/null") return p;
  return p.replace(/^[ab]\//, "");
}

export function parseUnifiedDiff(diff: string): ParsedDiff {
  const out: ParsedDiff = { lines: [], additions: 0, deletions: 0 };
  const raw = diff.replace(/\r\n?/g, "\n").split("\n");
  // Drop a single trailing empty line produced by a final newline.
  if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();

  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of raw) {
    const hunk = HUNK_RE.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[3]);
      oldLeft = hunk[2] !== undefined ? Number(hunk[2]) : 1;
      newLeft = hunk[4] !== undefined ? Number(hunk[4]) : 1;
      inHunk = true;
      out.lines.push({ kind: "hunk", text: line });
      continue;
    }

    if (!inHunk || (oldLeft <= 0 && newLeft <= 0)) {
      if (line.startsWith("--- ")) {
        out.oldPath = stripPrefix(line.slice(4));
        inHunk = false;
        continue;
      }
      if (line.startsWith("+++ ")) {
        out.newPath = stripPrefix(line.slice(4));
        inHunk = false;
        continue;
      }
      if (line.startsWith("\\")) {
        out.lines.push({ kind: "note", text: line });
        continue;
      }
      if (/^(diff |index |new file|deleted file|similarity|rename |old mode|new mode)/.test(line)) {
        continue;
      }
      if (!inHunk) {
        if (line.trim()) out.lines.push({ kind: "meta", text: line });
        continue;
      }
    }

    const marker = line.charAt(0);
    if (marker === "+") {
      out.lines.push({ kind: "add", text: line.slice(1), newNo });
      newNo++;
      newLeft--;
      out.additions++;
    } else if (marker === "-") {
      out.lines.push({ kind: "del", text: line.slice(1), oldNo });
      oldNo++;
      oldLeft--;
      out.deletions++;
    } else if (marker === "\\") {
      out.lines.push({ kind: "note", text: line });
    } else {
      // " " context, or an empty line whose trailing space was stripped.
      out.lines.push({
        kind: "ctx",
        text: marker === " " ? line.slice(1) : line,
        oldNo,
        newNo
      });
      oldNo++;
      newNo++;
      oldLeft--;
      newLeft--;
    }
  }

  return out;
}

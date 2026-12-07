/**
 * Lightweight C11 tokenizer for syntax highlighting QNX patches.
 * Line-oriented with block-comment state carried between lines so that
 * diff hunks highlight correctly. Not a parser: it only classifies spans.
 */

export type CTokenKind =
  | "plain"
  | "ws"
  | "comment"
  | "string"
  | "char"
  | "preproc"
  | "keyword"
  | "type"
  | "number"
  | "qnx"
  | "macro"
  | "func"
  | "punct";

export interface CToken {
  kind: CTokenKind;
  text: string;
}

export interface CLexState {
  inBlockComment: boolean;
}

export const initialLexState = (): CLexState => ({ inBlockComment: false });

const KEYWORDS = new Set([
  "auto", "break", "case", "const", "continue", "default", "do", "else",
  "enum", "extern", "for", "goto", "if", "inline", "register", "restrict",
  "return", "sizeof", "static", "struct", "switch", "typedef", "union",
  "volatile", "while", "_Alignas", "_Alignof", "_Atomic", "_Generic",
  "_Noreturn", "_Static_assert", "_Thread_local", "true", "false", "NULL"
]);

const TYPES = new Set([
  "void", "char", "short", "int", "long", "float", "double", "signed",
  "unsigned", "_Bool", "bool", "size_t", "ssize_t", "off_t", "pid_t",
  "uid_t", "time_t", "clockid_t", "timer_t", "int8_t", "int16_t",
  "int32_t", "int64_t", "uint8_t", "uint16_t", "uint32_t", "uint64_t",
  "uintptr_t", "intptr_t", "FILE"
]);

/** Exact QNX Neutrino / POSIX-RT names worth calling out. */
const QNX_NAMES = new Set([
  "MsgSend", "MsgSendv", "MsgSendPulse", "MsgReceive", "MsgReceivev",
  "MsgReceivePulse", "MsgReply", "MsgReplyv", "MsgError", "MsgRead",
  "MsgWrite", "MsgDeliverEvent", "ChannelCreate", "ChannelDestroy",
  "ConnectAttach", "ConnectDetach", "TimerTimeout", "TimerCreate",
  "TimerSettime", "SchedCtl", "SchedGet", "SchedSet", "ThreadCtl",
  "InterruptAttach", "InterruptAttachEvent", "InterruptWait", "ClockTime",
  "ClockCycles", "SIGEV_PULSE_INIT", "SIGEV_UNBLOCK_INIT",
  "SIGEV_INTR_INIT", "clock_nanosleep", "clock_gettime", "nanosleep",
  "name_attach", "name_detach", "name_open", "name_close", "devctl",
  "resmgr_attach", "resmgr_detach", "dispatch_create", "dispatch_block",
  "dispatch_handler", "iofunc_attr_init", "iofunc_func_init",
  "iofunc_read_verify", "procmgr_ability", "tracelogger", "traceprinter"
]);

const QNX_LOWER_PREFIX = /^(pthread_|sched_|resmgr_|iofunc_|dispatch_|procmgr_|name_|sem_|mq_|clock_|timer_)/;
const QNX_KERNEL_CALL = /^(Msg|Channel|Connect|Timer|Interrupt|Sched|Thread|Sync|Clock)[A-Z]\w*$/;
const QNX_CONST_PREFIX = /^(PTHREAD_|_NTO_|SCHED_|_PULSE_|DCMD_|PROCMGR_|CLOCK_|TIMER_|SIGEV_|_IO_|_RESMGR_|IOFUNC_|EOK$)/;

export function classifyIdentifier(
  word: string,
  next: string,
  extraQnx?: ReadonlySet<string>
): CTokenKind {
  if (extraQnx?.has(word)) return "qnx";
  if (KEYWORDS.has(word)) return "keyword";
  if (TYPES.has(word)) return "type";
  if (QNX_NAMES.has(word)) return "qnx";
  if (QNX_CONST_PREFIX.test(word)) return "qnx";
  if (/^[A-Za-z_]\w*_t$/.test(word)) return "type";
  if (QNX_KERNEL_CALL.test(word)) return "qnx";
  if (next === "(") {
    // e.g. pthread_mutexattr_setprotocol(), resmgr_attach()
    return QNX_LOWER_PREFIX.test(word) ? "qnx" : "func";
  }
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(word)) return "macro";
  return "plain";
}

const PUNCT = /[{}()[\];,.<>=!+\-*/%&|^~?:#]/;

/** Tokenizes one line of C and returns the state for the next line. */
export function tokenizeCLine(
  line: string,
  state: CLexState,
  extraQnx?: ReadonlySet<string>
): { tokens: CToken[]; state: CLexState } {
  const tokens: CToken[] = [];
  const push = (kind: CTokenKind, text: string) => {
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind && (kind === "plain" || kind === "ws" || kind === "punct")) {
      last.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  let i = 0;
  const n = line.length;
  let inBlock = state.inBlockComment;

  if (inBlock) {
    const end = line.indexOf("*/");
    if (end === -1) {
      push("comment", line);
      return { tokens, state: { inBlockComment: true } };
    }
    push("comment", line.slice(0, end + 2));
    i = end + 2;
    inBlock = false;
  }

  // Preprocessor directive: whole line (bar trailing comments) is preproc.
  const leading = /^\s*/.exec(line.slice(i))?.[0] ?? "";
  if (line.charAt(i + leading.length) === "#") {
    push("ws", leading);
    i += leading.length;
    let j = i;
    while (j < n) {
      if (line.startsWith("//", j) || line.startsWith("/*", j)) break;
      if (line[j] === '"' || line[j] === "<") {
        // keep include paths inside the directive colour but as string
        const close = line[j] === '"' ? '"' : ">";
        const end = line.indexOf(close, j + 1);
        if (end !== -1 && /^#\s*include/.test(line.slice(i, j).trim())) {
          push("preproc", line.slice(i, j));
          push("string", line.slice(j, end + 1));
          i = j = end + 1;
          continue;
        }
      }
      j++;
    }
    push("preproc", line.slice(i, j));
    i = j;
  }

  while (i < n) {
    const ch = line[i];

    if (line.startsWith("//", i)) {
      push("comment", line.slice(i));
      break;
    }
    if (line.startsWith("/*", i)) {
      const end = line.indexOf("*/", i + 2);
      if (end === -1) {
        push("comment", line.slice(i));
        inBlock = true;
        break;
      }
      push("comment", line.slice(i, end + 2));
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && line[j] !== ch) {
        if (line[j] === "\\") j++;
        j++;
      }
      push(ch === '"' ? "string" : "char", line.slice(i, Math.min(j + 1, n)));
      i = Math.min(j + 1, n);
      continue;
    }
    if (ch === " " || ch === "\t") {
      let j = i;
      while (j < n && (line[j] === " " || line[j] === "\t")) j++;
      push("ws", line.slice(i, j));
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(line[i + 1] ?? ""))) {
      const m = /^(0[xX][0-9a-fA-F']+|0[bB][01']+|(?:\d[\d']*)?\.?\d[\d']*(?:[eE][+-]?\d+)?)[uUlLfF]*/.exec(
        line.slice(i)
      );
      const text = m?.[0] || ch;
      push("number", text);
      i += text.length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /\w/.test(line[j])) j++;
      const word = line.slice(i, j);
      let k = j;
      while (k < n && (line[k] === " " || line[k] === "\t")) k++;
      push(classifyIdentifier(word, line[k] ?? "", extraQnx), word);
      i = j;
      continue;
    }
    if (PUNCT.test(ch)) {
      push("punct", ch);
      i++;
      continue;
    }
    push("plain", ch);
    i++;
  }

  return { tokens, state: { inBlockComment: inBlock } };
}

/** Tokenizes a full C source block line by line. */
export function tokenizeC(
  source: string,
  extraQnx?: ReadonlySet<string>
): CToken[][] {
  let state = initialLexState();
  return source.replace(/\r\n?/g, "\n").split("\n").map((line) => {
    const res = tokenizeCLine(line, state, extraQnx);
    state = res.state;
    return res.tokens;
  });
}

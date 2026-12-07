import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AnomalyKind, EnrichedTelemetry, FixPatch } from "@qnx-lens/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Repo root holding `target/demo_rig/*.c`. Both `src/` and `dist/` sit four levels
 * below it (repo/host/packages/bridge/{src,dist}); override with QNX_LENS_REPO_ROOT.
 */
export function getRepoRoot(): string {
  if (process.env.QNX_LENS_REPO_ROOT) {
    return path.resolve(process.env.QNX_LENS_REPO_ROOT);
  }
  return path.resolve(__dirname, "../../../..");
}

/* ---------- Minimal line-based unified diff (LCS) ---------- */

type DiffOp = { kind: "eq" | "del" | "add"; text: string; aLine: number; bLine: number };

function diffLines(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  // lcs[i][j] = LCS length of a[i..] and b[j..]
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = lcs[i]!;
    const next = lcs[i + 1]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] = a[i] === b[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: "eq", text: a[i]!, aLine: i + 1, bLine: j + 1 });
      i += 1;
      j += 1;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ kind: "del", text: a[i]!, aLine: i + 1, bLine: j + 1 });
      i += 1;
    } else {
      ops.push({ kind: "add", text: b[j]!, aLine: i + 1, bLine: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: "del", text: a[i]!, aLine: i + 1, bLine: j + 1 });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: "add", text: b[j]!, aLine: i + 1, bLine: j + 1 });
    j += 1;
  }
  return ops;
}

function splitLines(text: string): { lines: string[]; trailingNewline: boolean } {
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline ? text.slice(0, -1) : text;
  return { lines: body.length === 0 ? [] : body.split("\n"), trailingNewline };
}

/**
 * Produces a standard unified diff (`git apply` compatible) between two versions of
 * `relPath`, with `context` lines of context and correct `@@ -l,n +l,n @@` headers.
 */
export function createUnifiedDiff(
  relPath: string,
  before: string,
  after: string,
  context = 3
): string {
  const a = splitLines(before);
  const b = splitLines(after);
  if (a.trailingNewline !== b.trailingNewline) {
    throw new Error("createUnifiedDiff: trailing-newline changes are not supported");
  }
  const ops = diffLines(a.lines, b.lines);
  const changeIdx: number[] = [];
  ops.forEach((op, idx) => {
    if (op.kind !== "eq") changeIdx.push(idx);
  });
  if (changeIdx.length === 0) return "";

  // Group change indices into hunks whose context windows overlap
  const groups: Array<{ start: number; end: number }> = [];
  for (const idx of changeIdx) {
    const lo = Math.max(0, idx - context);
    const hi = Math.min(ops.length - 1, idx + context);
    const last = groups[groups.length - 1];
    if (last && lo <= last.end + 1) {
      last.end = Math.max(last.end, hi);
    } else {
      groups.push({ start: lo, end: hi });
    }
  }

  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  for (const g of groups) {
    const slice = ops.slice(g.start, g.end + 1);
    const first = slice[0]!;
    const aCount = slice.filter((o) => o.kind !== "add").length;
    const bCount = slice.filter((o) => o.kind !== "del").length;
    // For an empty side, unified diff uses the line *before* the hunk
    const aStart = aCount === 0 ? first.aLine - 1 : first.aLine;
    const bStart = bCount === 0 ? first.bLine - 1 : first.bLine;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) {
      out.push(`${op.kind === "eq" ? " " : op.kind === "del" ? "-" : "+"}${op.text}`);
    }
  }
  return `${out.join("\n")}\n`;
}

/* ---------- Patch recipes against target/demo_rig ---------- */

interface Edit {
  /** Exact text currently in the file (must occur exactly once). */
  find: string;
  replace: string;
}

interface PatchRecipe {
  id: string;
  title: string;
  file: string;
  rationale: string;
  qnxApis: string[];
  edits: Edit[];
}

const PI_MUTEX_RECIPE: PatchRecipe = {
  id: "lidar-resmgr-pi-mutex",
  title: "Restore priority inheritance on g_no_pi_lock",
  file: "target/demo_rig/lidar_resmgr.c",
  rationale:
    "With PTHREAD_PRIO_INHERIT the kernel raises bg_calibration (prio 10) to the waiting resmgr thread's priority while it holds the lock, so mid-priority work can no longer preempt the owner and stall brake_ctrl.",
  qnxApis: ["pthread_mutexattr_setprotocol", "PTHREAD_PRIO_INHERIT"],
  edits: [
    {
      find: [
        "     * textbook Mars-Pathfinder-style priority inversion on live QNX 8.0 hardware/QEMU.",
        "     */",
        "#ifdef PTHREAD_PRIO_NONE",
        "    pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_NONE);",
        "#endif",
        "    pthread_mutex_init(&g_no_pi_lock, &mattr);"
      ].join("\n"),
      replace: [
        "     * textbook Mars-Pathfinder-style priority inversion on live QNX 8.0 hardware/QEMU.",
        "     *",
        "     * Fix: request PTHREAD_PRIO_INHERIT explicitly. The owner of this lock is the",
        "     * prio-10 calibration thread; while lidar_resmgr (running at brake_ctrl's inherited",
        "     * prio 50) waits on it, the kernel boosts the owner so prio-25 work cannot preempt it.",
        "     */",
        "    pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_INHERIT);",
        "    pthread_mutex_init(&g_no_pi_lock, &mattr);"
      ].join("\n")
    }
  ]
};

const DEADLOCK_LIDAR_RECIPE: PatchRecipe = {
  id: "lidar-resmgr-pulse-instead-of-read",
  title: "Notify planner_node with a pulse instead of a blocking read",
  file: "target/demo_rig/lidar_resmgr.c",
  rationale:
    "lidar_resmgr no longer sends a synchronous _IO_READ to /dev/planner while holding brake_ctrl's rcvid; MsgSendPulse() is non-blocking, so the lidar_resmgr -> planner_node edge disappears from the wait-for graph and the cycle cannot form.",
  qnxApis: ["MsgSendPulse", "_PULSE_CODE_MINAVAIL", "MsgReply"],
  edits: [
    {
      find: [
        "#include <sys/resmgr.h>",
        "#endif",
        "",
        "static qnxlens_rig_shm_t *g_shm = NULL;"
      ].join("\n"),
      replace: [
        "#include <sys/resmgr.h>",
        "",
        "/* Pulse code used to tell planner_node a new frame is ready (no reply expected). */",
        "#define LIDAR_PULSE_FRAME_READY (_PULSE_CODE_MINAVAIL + 1)",
        "#endif",
        "",
        "static qnxlens_rig_shm_t *g_shm = NULL;"
      ].join("\n")
    },
    {
      find: [
        "    } else if (fault == FAULT_IPC_DEADLOCK) {",
        "        /*",
        "         * Synchronous call into /dev/planner while planner_node waits on /dev/lidar -> true IPC deadlock!",
        "         * CRITICAL QNX KERNEL NOTE: TimerTimeout() is one-shot per kernel call. Calling open() inside",
        "         * the loop consumes TimerTimeout on procnto path resolution before _IO_CONNECT reaches /dev/planner.",
        "         * By reusing a pre-opened FD (g_planner_fd), TimerTimeout arms the single _IO_READ MsgSend directly,",
        "         * guaranteeing clean <1.2s unwind on clear_fault.",
        "         */",
        "        if (g_planner_fd < 0) {",
        "            g_planner_fd = open(PLANNER_DEV_PATH, O_RDONLY);",
        "        }",
        "        if (g_planner_fd >= 0) {",
        "            while (!g_stop && g_shm && g_shm->active_fault == FAULT_IPC_DEADLOCK) {",
        "                uint64_t timeout_ns = 1200000000ULL; /* 1200ms */",
        "                TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,",
        "                             NULL, &timeout_ns, NULL);",
        "                char tmp[32];",
        "                ssize_t r = read(g_planner_fd, tmp, sizeof(tmp));",
        "                if (r >= 0) break;",
        "                if (errno != ETIMEDOUT) {",
        "                    close(g_planner_fd);",
        "                    g_planner_fd = -1;",
        "                    break;",
        "                }",
        "            }",
        "        }",
        "    } else if (fault == FAULT_PRIO_INVERSION) {"
      ].join("\n"),
      replace: [
        "    } else if (fault == FAULT_IPC_DEADLOCK) {",
        "        /*",
        "         * Fix: never block on /dev/planner while a client's rcvid is still unreplied.",
        "         * planner_node reads /dev/lidar from its own request handler, so a synchronous",
        "         * read here closes a SEND/REPLY cycle. A pulse is queued by the kernel and",
        "         * returns immediately; planner_node picks up the new frame on its own schedule.",
        "         * (In QNX an fd is a connection id, so the pre-opened g_planner_fd is a valid coid.)",
        "         */",
        "        if (g_planner_fd >= 0) {",
        "            (void)MsgSendPulse(g_planner_fd, -1, LIDAR_PULSE_FRAME_READY, 0);",
        "        }",
        "    } else if (fault == FAULT_PRIO_INVERSION) {"
      ].join("\n")
    }
  ]
};

const DEADLOCK_PLANNER_RECIPE: PatchRecipe = {
  id: "planner-node-no-back-call",
  title: "Reply from planner_io_read without calling back into /dev/lidar",
  file: "target/demo_rig/planner_node.c",
  rationale:
    "planner_io_read() replies immediately instead of reading /dev/lidar while holding lidar_resmgr's request; fresh lidar data still arrives through planner_poll_thread(), whose read stays bounded by TimerTimeout().",
  qnxApis: ["MsgReply", "TimerTimeout"],
  edits: [
    {
      find: [
        "    if (g_shm && g_shm->active_fault == FAULT_IPC_DEADLOCK) {",
        "        /* Completes the synchronous cycle: lidar_resmgr -> planner_node -> lidar_resmgr.",
        "           Reuses pre-opened g_lidar_fd so one-shot TimerTimeout arms _IO_READ MsgSend directly. */",
        "        if (g_lidar_fd < 0) {",
        "            g_lidar_fd = open(LIDAR_DEV_PATH, O_RDONLY);",
        "        }",
        "        if (g_lidar_fd >= 0) {",
        "            while (!g_stop && g_shm && g_shm->active_fault == FAULT_IPC_DEADLOCK) {",
        "                uint64_t timeout_ns = 1200000000ULL; /* 1200ms */",
        "                TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,",
        "                             NULL, &timeout_ns, NULL);",
        "                char buf[64];",
        "                ssize_t r = read(g_lidar_fd, buf, sizeof(buf));",
        "                if (r >= 0) break;",
        "                if (errno != ETIMEDOUT) {",
        "                    close(g_lidar_fd);",
        "                    g_lidar_fd = -1;",
        "                    break;",
        "                }",
        "            }",
        "        }",
        "    }",
        "",
        "    const char *resp = \"PLAN_OK\\n\";"
      ].join("\n"),
      replace: [
        "    /*",
        "     * Fix: do not read /dev/lidar from inside this handler. The caller may be",
        "     * lidar_resmgr itself, which cannot service our read until we reply, so the",
        "     * call would close a lidar_resmgr <-> planner_node wait-for cycle.",
        "     * planner_poll_thread() already refreshes lidar data with a TimerTimeout() guard.",
        "     */",
        "    const char *resp = \"PLAN_OK\\n\";"
      ].join("\n")
    }
  ]
};

const STALL_RECIPE: PatchRecipe = {
  id: "lidar-resmgr-no-sleep-in-io-read",
  title: "Stop sleeping inside lidar_io_read",
  file: "target/demo_rig/lidar_resmgr.c",
  rationale:
    "The client stays REPLY-blocked until MsgReply(), so a sleep in io_read is added directly to brake_ctrl's cycle time; the handler now copies out the current frame and replies at once.",
  qnxApis: ["MsgReply", "iofunc_read_verify"],
  edits: [
    {
      find: [
        "    if (fault == FAULT_STALL_REPLY) {",
        "        int delay_ms = (g_shm && g_shm->stall_delay_ms > 0) ? g_shm->stall_delay_ms : 120;",
        "        usleep((useconds_t)delay_ms * 1000U);",
        "    } else if (fault == FAULT_IPC_DEADLOCK) {"
      ].join("\n"),
      replace: [
        "    /*",
        "     * Fix: no sleeping in io_read. The client is REPLY-blocked (and has lent us its",
        "     * priority) until MsgReply() below, so any delay here lands on brake_ctrl's",
        "     * 20 ms cycle. Slow sensor work belongs in a worker thread that refreshes the",
        "     * frame; this handler only copies the latest frame out.",
        "     */",
        "    if (fault == FAULT_IPC_DEADLOCK) {"
      ].join("\n")
    }
  ]
};

const DEADLINE_RECIPE: PatchRecipe = {
  id: "brake-ctrl-absolute-period",
  title: "Pace brake_ctrl with an absolute 20 ms release time",
  file: "target/demo_rig/brake_ctrl.c",
  rationale:
    "usleep(20000 - dt) measures only the read, so scheduling delay after it accumulates as drift; clock_nanosleep(TIMER_ABSTIME) releases each cycle on a fixed 20 ms grid and restarts the grid after an overrun instead of bursting.",
  qnxApis: ["clock_nanosleep", "TIMER_ABSTIME", "CLOCK_MONOTONIC"],
  edits: [
    {
      find: [
        "    int prev_fault = FAULT_NONE;",
        "    int lidar_fd = -1;",
        ""
      ].join("\n"),
      replace: [
        "    int prev_fault = FAULT_NONE;",
        "    int lidar_fd = -1;",
        "    struct timespec next_release;",
        "    clock_gettime(CLOCK_MONOTONIC, &next_release);",
        ""
      ].join("\n")
    },
    {
      find: [
        "        if (dt < 20000ULL) {",
        "            usleep((useconds_t)(20000ULL - dt));",
        "        }",
        "    }",
        "    return 0;"
      ].join("\n"),
      replace: [
        "        /* Fix: release on an absolute 20 ms grid so delays do not accumulate as drift. */",
        "        next_release.tv_nsec += 20000000L;",
        "        if (next_release.tv_nsec >= 1000000000L) {",
        "            next_release.tv_sec += 1;",
        "            next_release.tv_nsec -= 1000000000L;",
        "        }",
        "        struct timespec now;",
        "        clock_gettime(CLOCK_MONOTONIC, &now);",
        "        if (now.tv_sec > next_release.tv_sec ||",
        "            (now.tv_sec == next_release.tv_sec && now.tv_nsec > next_release.tv_nsec)) {",
        "            next_release = now; /* overran: restart the grid instead of bursting */",
        "        }",
        "        clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next_release, NULL);",
        "    }",
        "    return 0;"
      ].join("\n")
    }
  ]
};

function applyEdits(source: string, edits: Edit[]): string | null {
  let out = source;
  for (const edit of edits) {
    const first = out.indexOf(edit.find);
    if (first === -1 || out.indexOf(edit.find, first + 1) !== -1) {
      // Anchor missing or ambiguous: the file changed, so this recipe no longer applies.
      return null;
    }
    out = out.slice(0, first) + edit.replace + out.slice(first + edit.find.length);
  }
  return out;
}

/** Builds a FixPatch for one recipe, or null if the source file is missing or has drifted. */
export function buildPatchFromRecipe(recipe: PatchRecipe, repoRoot = getRepoRoot()): FixPatch | null {
  const abs = path.join(repoRoot, recipe.file);
  let source: string;
  try {
    source = fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
  const patched = applyEdits(source, recipe.edits);
  if (patched === null || patched === source) return null;
  const unifiedDiff = createUnifiedDiff(recipe.file, source, patched);
  if (!unifiedDiff) return null;
  return {
    id: recipe.id,
    title: recipe.title,
    file: recipe.file,
    language: "c",
    rationale: recipe.rationale,
    qnxApis: recipe.qnxApis.slice(),
    unifiedDiff
  };
}

const RECIPES_BY_KIND: Partial<Record<AnomalyKind, PatchRecipe[]>> = {
  IPC_DEADLOCK: [DEADLOCK_LIDAR_RECIPE, DEADLOCK_PLANNER_RECIPE],
  PRIORITY_INVERSION: [PI_MUTEX_RECIPE],
  RESMGR_STALL: [STALL_RECIPE]
};

const KIND_BY_FAULT: Record<string, AnomalyKind | undefined> = {
  ipc_deadlock: "IPC_DEADLOCK",
  prio_inversion: "PRIORITY_INVERSION",
  stall_reply: "RESMGR_STALL"
};

/**
 * Returns applyable unified-diff patches for the root causes present in `telemetry`.
 * Each patch is generated from the current file contents under `target/demo_rig/`,
 * so hunk headers and context always match; each one applies on its own.
 * Healthy state (or APS-only saturation, which is a budget setting) returns [].
 */
export function buildFixPatches(
  telemetry: EnrichedTelemetry,
  repoRoot = getRepoRoot()
): FixPatch[] {
  const kinds = new Set<AnomalyKind>(telemetry.anomalies.map((a) => a.kind));
  if (telemetry.graph.deadlocks.length > 0) kinds.add("IPC_DEADLOCK");

  const rootKinds: AnomalyKind[] = (["IPC_DEADLOCK", "PRIORITY_INVERSION", "RESMGR_STALL"] as const).filter(
    (k) => kinds.has(k)
  );

  if (rootKinds.length === 0 && kinds.has("DEADLINE_MISS")) {
    // A deadline miss with no structural cause in this frame: if the target reports
    // an injected fault, that fault is the known cause; otherwise fix the loop pacing.
    const faultKind = KIND_BY_FAULT[telemetry.snapshot.rig_metrics.active_fault];
    if (faultKind) {
      rootKinds.push(faultKind);
    } else {
      const patch = buildPatchFromRecipe(DEADLINE_RECIPE, repoRoot);
      return patch ? [patch] : [];
    }
  }

  const patches: FixPatch[] = [];
  const seen = new Set<string>();
  for (const kind of rootKinds) {
    for (const recipe of RECIPES_BY_KIND[kind] ?? []) {
      if (seen.has(recipe.id)) continue;
      seen.add(recipe.id);
      const patch = buildPatchFromRecipe(recipe, repoRoot);
      if (patch) patches.push(patch);
    }
  }
  return patches;
}

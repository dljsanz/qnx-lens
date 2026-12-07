import {
  DiagnosisResult,
  EnrichedTelemetry,
  EvidenceRef,
  FixPatch,
  IncidentReport,
  TraceSummaryMessage
} from "@qnx-lens/shared";

const QNX_LENS_VERSION = "1.0.0";

function escapeMdCell(value: unknown): string {
  return String(value ?? "—")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function formatIsoStamp(iso: string): string {
  // e.g. 2026-12-07T18-40-00Z
  return iso.replace(/\.\d+Z$/, "Z").replace(/:/g, "-");
}

function formatBlockedDetail(
  blocked: EnrichedTelemetry["snapshot"]["processes"][number]["threads"][number]["blocked"],
  procNameByPid: Map<number, string>
): string {
  if (blocked.kind === "connect" && blocked.pid !== undefined) {
    const peer = procNameByPid.get(blocked.pid) ?? `pid:${blocked.pid}`;
    const ch = blocked.chid !== undefined ? `ch${blocked.chid}` : "ch?";
    const coid = blocked.coid !== undefined ? ` coid=${blocked.coid}` : "";
    return `${peer} (${blocked.pid}:${ch}${coid})`;
  }
  if (blocked.kind === "sync") {
    const owner =
      blocked.pid !== undefined
        ? `${procNameByPid.get(blocked.pid) ?? `pid:${blocked.pid}`}${blocked.tid !== undefined ? `:tid${blocked.tid}` : ""}`
        : "";
    const sync = blocked.sync_id ? `sync=${blocked.sync_id}` : "mutex";
    return owner ? `${sync} held by ${owner}` : sync;
  }
  if (blocked.kind === "channel" && blocked.chid !== undefined) {
    return `channel ch${blocked.chid}`;
  }
  if (blocked.kind === "join" && blocked.tid !== undefined) {
    return `join tid${blocked.tid}`;
  }
  return blocked.kind;
}

/**
 * Builds a sober, GitHub-flavored Markdown incident report ready to paste into
 * a GitHub Issue, Jira ticket, or PR review.
 */
export function buildIncidentReport(
  telemetry: EnrichedTelemetry,
  diagnosis: DiagnosisResult,
  opts?: { trace?: TraceSummaryMessage | null }
): IncidentReport {
  const generatedAt = new Date().toISOString();
  const { snapshot, connection } = telemetry;
  const { host, rig_metrics: rig } = snapshot;
  const trace = opts?.trace !== undefined ? opts.trace : telemetry.latestTrace;
  const procNameByPid = new Map(snapshot.processes.map((p) => [p.pid, p.name]));

  const faultSlug = (rig.active_fault || "none").replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `qnxlens-incident-${faultSlug}-${formatIsoStamp(generatedAt)}.md`;
  const capturedIso =
    snapshot.ts_ns > 1_000_000_000_000_000
      ? new Date(Math.round(snapshot.ts_ns / 1_000_000)).toISOString()
      : `${snapshot.ts_ns} ns`;

  const lines: string[] = [];

  lines.push(`# ${diagnosis.headline}`);
  lines.push("");

  // Metadata table
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Severity | \`${diagnosis.severity}\` |`);
  lines.push(`| Active fault | \`${rig.active_fault}\` |`);
  lines.push(`| Target address | \`${escapeMdCell(connection.targetAddr)}\` |`);
  lines.push(`| Mode / Source | \`${connection.mode}\` / \`${host.source_mode}\` |`);
  lines.push(`| QNX version | \`${escapeMdCell(host.qnx_ver)}\` |`);
  lines.push(`| Kernel | \`${escapeMdCell(host.kernel)}\` |`);
  lines.push(`| Architecture / CPUs | \`${escapeMdCell(host.arch)}\` (${host.cpus} CPUs) |`);
  lines.push(`| procfs scope | \`${host.procfs_scope}\` (APS: ${host.aps_enabled ? "enabled" : "POSIX RT"}) |`);
  lines.push(`| Captured at | \`${capturedIso}\` (seq \`${snapshot.seq}\`) |`);
  lines.push("");

  // Impact
  lines.push("## Impact");
  lines.push("");
  lines.push("| Metric | Observed | Budget / Target |");
  lines.push("| --- | ---: | ---: |");
  lines.push(`| Brake loop rate | ${rig.brake_loop_hz} Hz | 50.0 Hz |`);
  lines.push(`| Brake last latency | ${rig.brake_last_latency_us} us | < 20,000 us |`);
  lines.push(`| Brake p99 latency | ${rig.brake_p99_us} us | < 2,000 us |`);
  if (rig.brake_p50_us !== undefined) {
    lines.push(`| Brake p50 latency | ${rig.brake_p50_us} us | < 500 us |`);
  }
  lines.push(`| Deadline misses (cumulative) | ${rig.deadline_misses} | 0 |`);
  lines.push(`| Active anomalies / deadlocks | ${telemetry.anomalies.length} / ${telemetry.graph.deadlocks.length} | 0 / 0 |`);
  lines.push("");

  // Root cause
  lines.push("## Root cause");
  lines.push("");
  lines.push(diagnosis.rootCause);
  lines.push("");

  // QNX mechanism
  lines.push("## QNX mechanism");
  lines.push("");
  lines.push(diagnosis.qnxMechanism);
  lines.push("");

  // Evidence
  lines.push("## Evidence");
  lines.push("");
  if (diagnosis.evidenceChain.length > 0) {
    for (const item of diagnosis.evidenceChain) {
      lines.push(`- ${item}`);
    }
    lines.push("");
  }

  const refs: EvidenceRef[] = diagnosis.evidenceRefs ?? [];
  if (refs.length > 0) {
    lines.push("| Process | PID | TID | CHID | COID | State | Detail |");
    lines.push("| --- | ---: | ---: | ---: | ---: | --- | --- |");
    for (const r of refs) {
      lines.push(
        `| ${escapeMdCell(r.processName ?? procNameByPid.get(r.pid) ?? `pid:${r.pid}`)} | ${r.pid} | ${r.tid ?? "—"} | ${r.chid ?? "—"} | ${r.coid ?? "—"} | ${r.state ? `\`${r.state}\`` : "—"} | ${escapeMdCell(r.label)} |`
      );
    }
    lines.push("");
  }

  // Blocked threads (SEND / REPLY / MUTEX)
  lines.push("## Blocked threads");
  lines.push("");
  const blockedRows: Array<{
    process: string;
    pid: number;
    tid: number;
    name: string;
    state: string;
    prio: string;
    target: string;
  }> = [];

  for (const proc of snapshot.processes) {
    for (const t of proc.threads) {
      if (t.state === "SEND" || t.state === "REPLY" || t.state === "MUTEX") {
        const piSuffix = t.priority > t.real_priority ? ` (PI +${t.priority - t.real_priority})` : "";
        blockedRows.push({
          process: proc.name,
          pid: proc.pid,
          tid: t.tid,
          name: t.name ?? `tid_${t.tid}`,
          state: t.state,
          prio: `${t.real_priority}->${t.priority}${piSuffix}`,
          target: formatBlockedDetail(t.blocked, procNameByPid)
        });
      }
    }
  }

  if (blockedRows.length > 0) {
    lines.push("| Process | PID | TID | Thread | State | Priority (base->eff) | Blocked on |");
    lines.push("| --- | ---: | ---: | --- | --- | --- | --- |");
    for (const row of blockedRows) {
      lines.push(
        `| ${escapeMdCell(row.process)} | ${row.pid} | ${row.tid} | ${escapeMdCell(row.name)} | \`${row.state}\` | ${escapeMdCell(row.prio)} | ${escapeMdCell(row.target)} |`
      );
    }
  } else {
    lines.push("No threads in `SEND`, `REPLY`, or `MUTEX` state in this snapshot.");
  }
  lines.push("");

  // Proposed fix
  lines.push("## Proposed fix");
  lines.push("");
  const patches: FixPatch[] = diagnosis.fixPatches ?? [];
  if (patches.length > 0) {
    for (const patch of patches) {
      lines.push(`### ${patch.title}`);
      lines.push("");
      lines.push(`- **File**: \`${patch.file}\``);
      if (patch.qnxApis.length > 0) {
        lines.push(`- **QNX APIs**: ${patch.qnxApis.map((api) => `\`${api}\``).join(", ")}`);
      }
      lines.push(`- **Rationale**: ${patch.rationale}`);
      lines.push("");
      lines.push("```diff");
      lines.push(patch.unifiedDiff.trimEnd());
      lines.push("```");
      lines.push("");
    }
  } else if (diagnosis.recommendedFixC.trim().length > 0) {
    lines.push("No repository diff is required for the current state. Reference snippet:");
    lines.push("");
    lines.push("```c");
    lines.push(diagnosis.recommendedFixC.trimEnd());
    lines.push("```");
    lines.push("");
  } else {
    lines.push("No code changes required.");
    lines.push("");
  }

  // Verification checklist
  lines.push("## Verification");
  lines.push("");
  for (const step of diagnosis.verificationSteps) {
    lines.push(`- [ ] ${step}`);
  }
  lines.push("");

  // Optional trace burst
  if (trace) {
    lines.push("## Trace burst");
    lines.push("");
    lines.push("| Metric | Value |");
    lines.push("| --- | ---: |");
    lines.push(`| Capture duration | ${trace.duration_ms} ms |`);
    lines.push(`| Total kernel events | ${trace.total_events} |`);
    lines.push(`| Context switches | ${trace.context_switches} |`);
    lines.push(
      `| IPC calls (send / recv / reply / pulse) | ${trace.ipc_calls.msg_sendv} / ${trace.ipc_calls.msg_receivev} / ${trace.ipc_calls.msg_replyv} / ${trace.ipc_calls.pulses} |`
    );
    lines.push(
      `| IPC latency (p50 / p95 / p99 / max) | ${trace.ipc_latency_us.p50.toFixed(1)} / ${trace.ipc_latency_us.p95.toFixed(1)} / ${trace.ipc_latency_us.p99.toFixed(1)} / ${trace.ipc_latency_us.max.toFixed(1)} us |`
    );
    lines.push("");

    if (trace.top_talkers.length > 0) {
      lines.push("| From | To | Count | Avg latency (us) |");
      lines.push("| --- | --- | ---: | ---: |");
      for (const talker of trace.top_talkers) {
        lines.push(
          `| ${escapeMdCell(talker.from)} | ${escapeMdCell(talker.to)} | ${talker.count} | ${talker.avg_us.toFixed(1)} |`
        );
      }
      lines.push("");
    }
  }

  lines.push("---");
  lines.push(`Generated by QNX-Lens ${QNX_LENS_VERSION} · ${diagnosis.engine} engine`);
  lines.push("");

  return {
    generatedAt,
    title: diagnosis.headline,
    severity: diagnosis.severity,
    filename,
    markdown: lines.join("\n")
  };
}

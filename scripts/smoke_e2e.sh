#!/usr/bin/env bash
# QNX-Lens Full End-to-End Integration & Regression Smoke Suite (M1..M6)
# Runs strictly inside the repository using an ephemeral Bridge port (default: 4179).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${SMOKE_PORT:-4179}"
BASE_URL="http://127.0.0.1:${PORT}"

BRIDGE_PID=""
BRIDGE_LOG="$(mktemp "${TMPDIR:-/tmp}/qnx-lens-smoke-bridge.XXXXXX.log")"

cleanup() {
  local exit_code=$?
  if [[ -n "${BRIDGE_PID}" ]] && kill -0 "${BRIDGE_PID}" 2>/dev/null; then
    kill "${BRIDGE_PID}" 2>/dev/null || true
    wait "${BRIDGE_PID}" 2>/dev/null || true
  fi
  if [[ "${exit_code}" -ne 0 ]] && [[ -s "${BRIDGE_LOG}" ]]; then
    echo "--- [smoke_e2e] Bridge log tail ---" >&2
    tail -n 40 "${BRIDGE_LOG}" >&2 || true
    echo "-----------------------------------" >&2
  fi
  rm -f "${BRIDGE_LOG}"
}
trap cleanup EXIT INT TERM

echo "================================================================"
echo "[smoke_e2e] QNX-Lens End-to-End Verification (port=${PORT})"
echo "================================================================"

echo ""
echo "[1/6] Running M1 Target C11 host unit tests (make -C target host-test)..."
make -C "${REPO_ROOT}/target" host-test

echo ""
echo "[2/6] Building all 5 Host workspaces (npm --prefix host run build)..."
npm --prefix "${REPO_ROOT}/host" run build

echo ""
echo "[3/6] Running Host unit & integration test suites (npm --prefix host test)..."
npm --prefix "${REPO_ROOT}/host" test

echo ""
echo "[4/6] Starting compiled Bridge on ${BASE_URL} (QNX_LENS_MODE=mock) & verifying REST + Web + Replay + live MCP stdio..."
PORT="${PORT}" QNX_LENS_MODE=mock node "${REPO_ROOT}/host/packages/bridge/dist/index.js" >"${BRIDGE_LOG}" 2>&1 &
BRIDGE_PID=$!

# Poll /api/health until ready (up to 10s)
READY=0
for _ in $(seq 1 50); do
  if ! kill -0 "${BRIDGE_PID}" 2>/dev/null; then
    echo "[FAIL] Bridge process exited prematurely." >&2
    exit 1
  fi
  if curl -fsS "${BASE_URL}/api/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.2
done

if [[ "${READY}" -ne 1 ]]; then
  echo "[FAIL] Bridge did not become healthy on ${BASE_URL} within 10s." >&2
  exit 1
fi
echo "  [OK] Bridge listening on ${BASE_URL} (pid=${BRIDGE_PID})"

(
  cd "${REPO_ROOT}/host"
  SMOKE_BASE_URL="${BASE_URL}" node --input-type=module - <<'EOF'
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BASE = process.env.SMOKE_BASE_URL;
assert.ok(BASE, "SMOKE_BASE_URL must be set");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(path, init) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    ...init
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new Error(`Expected JSON from ${path} (HTTP ${res.status}), got: ${text.slice(0, 200)}`);
  }
  return { status: res.status, json };
}

function parseToolPayload(result) {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  const textBlocks = (result.content ?? []).filter((c) => c.type === "text").map((c) => c.text);
  for (let i = textBlocks.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(textBlocks[i]);
    } catch {
      // try previous text block
    }
  }
  throw new Error(`No JSON payload found in MCP tool result: ${JSON.stringify(result)}`);
}

// 4.1 Static built React Web Cockpit
{
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200, "GET / must return HTTP 200");
  const html = await res.text();
  assert.ok(html.includes('<div id="root">'), 'GET / HTML must contain <div id="root">');
  console.log("  [OK] GET / -> HTTP 200 built React cockpit (<div id=\"root\">)");
}

// 4.2 GET /api/health
{
  const { status, json } = await fetchJson("/api/health");
  assert.equal(status, 200);
  assert.equal(json.ok, true, "GET /api/health must return ok: true");
  assert.equal(json.mode, "mock");
  assert.equal(json.connected, true);
  console.log(`  [OK] GET /api/health -> ok=true mode=${json.mode} connected=${json.connected}`);
}

// 4.3 GET /api/state (valid EnrichedTelemetry with active PI events)
{
  const { status, json } = await fetchJson("/api/state");
  assert.equal(status, 200);
  assert.ok(json.snapshot && Array.isArray(json.snapshot.processes), "snapshot.processes required");
  assert.ok(json.connection && json.connection.mode === "mock", "connection.mode must be mock");
  assert.ok(json.graph && Array.isArray(json.graph.nodes) && Array.isArray(json.graph.edges), "graph required");
  assert.ok(Array.isArray(json.piEvents) && json.piEvents.length > 0, "piEvents.length must be > 0");
  console.log(
    `  [OK] GET /api/state -> processes=${json.snapshot.processes.length} piEvents=${json.piEvents.length} fault=${json.snapshot.rig_metrics.active_fault}`
  );
}

// 4.4 POST /api/fault (ipc_deadlock) -> wait 600ms -> GET /api/anomalies
{
  const { status, json } = await fetchJson("/api/fault", {
    method: "POST",
    body: JSON.stringify({ scenario: "ipc_deadlock" })
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true, "POST /api/fault ipc_deadlock must return ok: true");

  await sleep(600);

  const anomRes = await fetchJson("/api/anomalies");
  assert.equal(anomRes.status, 200);
  const kinds = (anomRes.json.anomalies ?? []).map((a) => a.kind);
  assert.ok(kinds.includes("IPC_DEADLOCK"), `Expected IPC_DEADLOCK in anomalies, got: ${JSON.stringify(kinds)}`);
  assert.ok(
    Array.isArray(anomRes.json.deadlocks) && anomRes.json.deadlocks.length >= 1,
    `Expected deadlocks.length >= 1, got: ${JSON.stringify(anomRes.json.deadlocks)}`
  );
  console.log(
    `  [OK] POST /api/fault (ipc_deadlock) -> GET /api/anomalies detected ${kinds.join(", ")} (deadlocks=${anomRes.json.deadlocks.length})`
  );
}

// 4.5 POST /api/diagnose -> critical severity, non-empty rootCause & recommendedFixC
{
  const { status, json } = await fetchJson("/api/diagnose", {
    method: "POST",
    body: JSON.stringify({ question: "Why did brake_ctrl stall during ipc_deadlock?" })
  });
  assert.equal(status, 200);
  assert.equal(json.severity, "critical", `Expected severity 'critical', got '${json.severity}'`);
  assert.ok(typeof json.rootCause === "string" && json.rootCause.trim().length > 0, "rootCause must be non-empty");
  assert.ok(
    typeof json.recommendedFixC === "string" && json.recommendedFixC.trim().length > 0,
    "recommendedFixC must be non-empty"
  );
  console.log(`  [OK] POST /api/diagnose -> engine=${json.engine} severity=${json.severity} headline="${json.headline}"`);
}

// 4.6 POST /api/trace/capture -> valid trace_summary with context_switches > 0
{
  const { status, json } = await fetchJson("/api/trace/capture", {
    method: "POST",
    body: JSON.stringify({ durationMs: 250 })
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.ok(json.trace && json.trace.type === "trace_summary", "trace.type must be trace_summary");
  assert.ok(
    typeof json.trace.context_switches === "number" && json.trace.context_switches > 0,
    `Expected context_switches > 0, got ${json.trace?.context_switches}`
  );
  console.log(
    `  [OK] POST /api/trace/capture -> events=${json.trace.total_events} context_switches=${json.trace.context_switches}`
  );
}

// 4.7 POST /api/fault/clear -> wait 600ms -> GET /api/state confirms active_fault === "none" & anomalies === 0
{
  const { status, json } = await fetchJson("/api/fault/clear", { method: "POST" });
  assert.equal(status, 200);
  assert.equal(json.ok, true);

  await sleep(600);

  const stateRes = await fetchJson("/api/state");
  assert.equal(stateRes.status, 200);
  assert.equal(
    stateRes.json.snapshot.rig_metrics.active_fault,
    "none",
    `Expected active_fault === 'none', got '${stateRes.json.snapshot.rig_metrics.active_fault}'`
  );
  assert.equal(
    stateRes.json.anomalies.length,
    0,
    `Expected 0 anomalies after clear, got ${JSON.stringify(stateRes.json.anomalies)}`
  );
  console.log("  [OK] POST /api/fault/clear -> GET /api/state confirmed active_fault=none & anomalies=0");
}

// 4.8 POST /api/mode -> replay qnx8_ipc_deadlock.qnxlens.ndjson -> wait 500ms -> GET /api/state
{
  const { status, json } = await fetchJson("/api/mode", {
    method: "POST",
    body: JSON.stringify({
      mode: "replay",
      replayFile: "qnx8_ipc_deadlock.qnxlens.ndjson"
    })
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);

  await sleep(500);

  const stateRes = await fetchJson("/api/state");
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json.connection.mode, "replay", "connection.mode must be replay");
  const kinds = (stateRes.json.anomalies ?? []).map((a) => a.kind);
  assert.ok(
    kinds.includes("IPC_DEADLOCK"),
    `Expected replay anomalies to include IPC_DEADLOCK, got ${JSON.stringify(kinds)}`
  );
  console.log(
    `  [OK] POST /api/mode (replay: ${stateRes.json.connection.replayFile}) -> mode=replay anomalies=${kinds.join(", ")}`
  );
}

// 4.9 Switch back to mock & test live MCP stdio server (packages/mcp/dist/index.js)
{
  const { status, json } = await fetchJson("/api/mode", {
    method: "POST",
    body: JSON.stringify({ mode: "mock" })
  });
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  await sleep(300);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["packages/mcp/dist/index.js"],
    env: {
      ...process.env,
      QNX_LENS_BRIDGE_URL: BASE
    },
    stderr: "pipe"
  });

  const client = new Client(
    { name: "qnx-lens-smoke-e2e", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);

    // 4.9a tools/list -> 9 tools (Stage 4B adds qnx_export_incident_report)
    const listRes = await client.listTools();
    assert.equal(
      listRes.tools.length,
      9,
      `Expected 9 MCP tools, got ${listRes.tools.length}: ${listRes.tools.map((t) => t.name).join(", ")}`
    );
    console.log(`  [OK] MCP tools/list -> 9 tools registered`);

    // 4.9b qnx_get_system_overview
    const overviewRes = await client.callTool({ name: "qnx_get_system_overview", arguments: {} });
    assert.notEqual(overviewRes.isError, true, `qnx_get_system_overview failed: ${JSON.stringify(overviewRes)}`);
    const overview = parseToolPayload(overviewRes);
    assert.equal(overview.connection?.mode, "mock");
    assert.ok((overview.counts?.processes ?? 0) >= 5, "Expected >= 5 processes in overview");
    console.log(
      `  [OK] MCP qnx_get_system_overview -> processes=${overview.counts.processes} threads=${overview.counts.threads} fault=${overview.rigMetrics.active_fault}`
    );

    // 4.9c qnx_run_chaos_experiment (stall_reply)
    const chaosRes = await client.callTool({
      name: "qnx_run_chaos_experiment",
      arguments: { scenario: "stall_reply", delay_ms: 150 }
    });
    assert.notEqual(chaosRes.isError, true, `qnx_run_chaos_experiment failed: ${JSON.stringify(chaosRes)}`);
    const chaos = parseToolPayload(chaosRes);
    assert.equal(chaos.ok, true);
    assert.equal(chaos.scenario, "stall_reply");
    console.log(`  [OK] MCP qnx_run_chaos_experiment (stall_reply) -> ok=true`);

    await sleep(500);

    // 4.9d qnx_detect_anomalies
    const detectRes = await client.callTool({
      name: "qnx_detect_anomalies",
      arguments: { include_diagnosis: true }
    });
    assert.notEqual(detectRes.isError, true, `qnx_detect_anomalies failed: ${JSON.stringify(detectRes)}`);
    const detected = parseToolPayload(detectRes);
    const detectedKinds = (detected.anomalies ?? []).map((a) => a.kind);
    assert.ok(
      detectedKinds.includes("RESMGR_STALL"),
      `Expected RESMGR_STALL in MCP anomalies, got ${JSON.stringify(detectedKinds)}`
    );
    assert.ok(detected.diagnosis && detected.diagnosis.rootCause, "Expected diagnosis in qnx_detect_anomalies");
    assert.ok(
      Array.isArray(detected.fix_patches) && detected.fix_patches.length >= 1,
      `Expected >=1 fix_patches in qnx_detect_anomalies, got ${JSON.stringify(detected.fix_patches)}`
    );
    console.log(
      `  [OK] MCP qnx_detect_anomalies -> anomalies=${detectedKinds.join(", ")} diagnosis_severity=${detected.diagnosis.severity} fix_patches=${detected.fix_patches.length}`
    );

    // 4.9d2 qnx_export_incident_report (live MCP -> live Bridge)
    const reportRes = await client.callTool({
      name: "qnx_export_incident_report",
      arguments: {}
    });
    assert.notEqual(reportRes.isError, true, `qnx_export_incident_report failed: ${JSON.stringify(reportRes)}`);
    const report = parseToolPayload(reportRes);
    assert.ok(typeof report.markdown === "string" && report.markdown.includes("## Proposed fix"), "Expected ## Proposed fix in incident report markdown");
    assert.ok(report.markdown.includes("```diff"), "Expected ```diff block in incident report markdown");
    console.log(
      `  [OK] MCP qnx_export_incident_report -> filename=${report.filename} severity=${report.severity} len=${report.markdown.length}`
    );

    // 4.9e qnx_clear_fault_and_verify
    const clearRes = await client.callTool({
      name: "qnx_clear_fault_and_verify",
      arguments: { verify_wait_ms: 800 }
    });
    assert.notEqual(clearRes.isError, true, `qnx_clear_fault_and_verify failed: ${JSON.stringify(clearRes)}`);
    const cleared = parseToolPayload(clearRes);
    const isRecovered = cleared.verified === true || cleared.recovered === true;
    assert.equal(
      isRecovered,
      true,
      `Expected qnx_clear_fault_and_verify recovery to be true, got: ${JSON.stringify(cleared)}`
    );
    assert.equal(cleared.checks?.faultCleared, true, "checks.faultCleared must be true");
    assert.equal(cleared.checks?.anomaliesCleared, true, "checks.anomaliesCleared must be true");
    assert.equal(cleared.checks?.deadlocksCleared, true, "checks.deadlocksCleared must be true");
    assert.equal(cleared.checks?.brakeLatencyRecovered, true, "checks.brakeLatencyRecovered must be true");
    console.log(
      `  [OK] MCP qnx_clear_fault_and_verify -> verified=${cleared.verified} fault=${cleared.after?.activeFault} brake_last=${cleared.after?.brakeLastLatencyUs}us`
    );
  } finally {
    await client.close();
  }
}
EOF
)

# Stop bridge now that step 4 finished cleanly
if [[ -n "${BRIDGE_PID}" ]] && kill -0 "${BRIDGE_PID}" 2>/dev/null; then
  kill "${BRIDGE_PID}" 2>/dev/null || true
  wait "${BRIDGE_PID}" 2>/dev/null || true
  BRIDGE_PID=""
fi

echo ""
echo "[5/6] Building M6 Codelab (codelab/build_codelab.sh) & verifying static outputs..."
"${REPO_ROOT}/codelab/build_codelab.sh"

CODELAB_HTML="${REPO_ROOT}/codelab/docs/qnx8-live-microkernel-debugging/index.html"
CODELAB_INDEX="${REPO_ROOT}/codelab/docs/index.html"

if [[ ! -s "${CODELAB_HTML}" ]]; then
  echo "[FAIL] Missing or empty Codelab HTML: ${CODELAB_HTML}" >&2
  exit 1
fi
if [[ ! -s "${CODELAB_INDEX}" ]]; then
  echo "[FAIL] Missing or empty Codelab redirect index: ${CODELAB_INDEX}" >&2
  exit 1
fi
echo "  [OK] Verified non-empty ${CODELAB_HTML} ($(wc -c < "${CODELAB_HTML}" | tr -d ' ') bytes)"
echo "  [OK] Verified non-empty ${CODELAB_INDEX} ($(wc -c < "${CODELAB_INDEX}" | tr -d ' ') bytes)"

echo ""
echo "[6/6] Running public-release compliance check (scripts/check_compliance.sh)..."
"${REPO_ROOT}/scripts/check_compliance.sh"

echo ""
echo "================================================================"
echo "[smoke_e2e] ALL 6 STAGES PASSED"
echo "================================================================"

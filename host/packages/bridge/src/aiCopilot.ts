import { DiagnosisResult, EnrichedTelemetry } from "@qnx-lens/shared";
import { diagnoseDeterministic } from "./anomalyRules.js";

const LLM_TIMEOUT_MS = 8000;

function buildPrompt(telemetry: EnrichedTelemetry, base: DiagnosisResult, question?: string): string {
  const compact = {
    fault: telemetry.snapshot.rig_metrics.active_fault,
    rig_metrics: telemetry.snapshot.rig_metrics,
    deadlocks: telemetry.graph.deadlocks,
    piEvents: telemetry.piEvents,
    anomalies: telemetry.anomalies.map((a) => ({
      kind: a.kind,
      severity: a.severity,
      title: a.title,
      summary: a.summary
    })),
    aps: telemetry.snapshot.aps,
    latestTrace: telemetry.latestTrace,
    deterministicBase: {
      headline: base.headline,
      rootCause: base.rootCause,
      qnxMechanism: base.qnxMechanism
    },
    userQuestion: question ?? null
  };

  return [
    "You are QNX-Lens AI Copilot, a principal QNX Neutrino 8.0 RTOS microkernel engineer.",
    "Given the live telemetry JSON and deterministic baseline below, refine the diagnosis concisely with deep QNX 8.0 accuracy.",
    "Return ONLY valid JSON matching these exact string/array keys: headline, rootCause, qnxMechanism, evidenceChain (string[]), recommendedFixC (string), verificationSteps (string[]), severity ('healthy'|'warning'|'critical').",
    JSON.stringify(compact)
  ].join("\n");
}

export function tryMergeLlmJson(rawText: string, base: DiagnosisResult): DiagnosisResult | null {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  try {
    const parsed = JSON.parse(cleaned) as Partial<DiagnosisResult>;
    if (!parsed.headline || !parsed.rootCause || !parsed.qnxMechanism) {
      return null;
    }
    const sev =
      parsed.severity === "healthy" || parsed.severity === "warning" || parsed.severity === "critical"
        ? parsed.severity
        : base.severity;

    return {
      generatedAt: new Date().toISOString(),
      engine: "hybrid_llm",
      severity: sev,
      headline: String(parsed.headline),
      rootCause: String(parsed.rootCause),
      qnxMechanism: String(parsed.qnxMechanism),
      evidenceChain:
        Array.isArray(parsed.evidenceChain) && parsed.evidenceChain.length > 0
          ? parsed.evidenceChain.map(String)
          : base.evidenceChain,
      recommendedFixC:
        typeof parsed.recommendedFixC === "string" && parsed.recommendedFixC.trim().length > 0
          ? parsed.recommendedFixC
          : base.recommendedFixC,
      verificationSteps:
        Array.isArray(parsed.verificationSteps) && parsed.verificationSteps.length > 0
          ? parsed.verificationSteps.map(String)
          : base.verificationSteps,
      // Evidence refs and patches come from telemetry and the real sources, never from the LLM
      ...(base.evidenceRefs ? { evidenceRefs: base.evidenceRefs } : {}),
      ...(base.fixPatches ? { fixPatches: base.fixPatches } : {})
    };
  } catch {
    return null;
  }
}

async function callGemini(apiKey: string, prompt: string): Promise<string | null> {
  const model = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);

  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
      }),
      signal: controller.signal
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAi(apiKey: string, prompt: string): Promise<string | null> {
  const model = process.env.OPENAI_MODEL ?? "gpt-4o-mini";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);

  try {
    const resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "You are a QNX 8.0 microkernel expert. Reply strictly in JSON." },
          { role: "user", content: prompt }
        ]
      }),
      signal: controller.signal
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Hybrid AI diagnosis: always produces a deterministic zero-API-key DiagnosisResult,
 * optionally enriched by Gemini or OpenAI when GEMINI_API_KEY / OPENAI_API_KEY is set.
 * Guaranteed clean fallback to deterministic on any error or timeout.
 */
export async function diagnoseTelemetry(
  telemetry: EnrichedTelemetry,
  question?: string
): Promise<DiagnosisResult> {
  const base = diagnoseDeterministic(telemetry, question);

  if (process.env.QNX_LENS_DISABLE_LLM === "1") {
    return base;
  }

  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();

  if (!geminiKey && !openaiKey) {
    return base;
  }

  const prompt = buildPrompt(telemetry, base, question);
  const raw = geminiKey
    ? await callGemini(geminiKey, prompt)
    : openaiKey
      ? await callOpenAi(openaiKey, prompt)
      : null;

  if (!raw) {
    return base;
  }

  return tryMergeLlmJson(raw, base) ?? base;
}

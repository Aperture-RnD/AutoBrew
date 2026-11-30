// SPDX-License-Identifier: UNLICENSED
/**
 * Deterministic mock LLM for unit tests, the eval suite and the local stack, so the whole
 * assistant runs without a provider key. It reads ONLY what a real model would get: the
 * chat messages. It extracts the fenced device-data JSON from the user message (proving
 * retrieval happened and reached the prompt), answers from those values by keyword
 * matching, and replies in the JSON format the system prompt requests.
 *
 * It never treats anything inside the data block as an instruction (it only reads typed
 * fields), which is the behaviour the prompt asks of a real model. It is NOT evidence
 * that a real model resists injection; the eval suite also runs hostile fake models
 * against the post-processor for that.
 */
import type { LlmMessage, LlmProvider, LlmRequest, LlmResult } from "../../core/ports.ts";

/** Model ID reported by the mock. */
export const MOCK_MODEL_ID = "autobrew-mock-llm";

/** Minimal views of the context fields the mock reads. */
interface MockChannel {
  ch: number;
  label: string | null;
  kind: string;
  unit: string;
  value: number | null;
  status: string;
}
interface MockStats {
  ch: number;
  label: string | null;
  kind: string;
  unit: string;
  min: number | null;
  max: number | null;
  mean: number | null;
}
interface MockNode {
  nodeId: string;
  name: string;
  connectivity: string;
  lastSeenAt: string | null;
  latest: { ts: string; ageMinutes: number; channels: MockChannel[] } | null;
  mode: string | null;
  outputs: { id: number; label: string | null; kind: string; state: string }[];
  faults: string[];
  gateway: { online: boolean; since: string } | null;
  history24h: { channels: MockStats[]; gaps: { from: string; minutes: number }[] } | null;
}

/** Topic keywords → what to report. Order matters: first match wins for each word. */
const KIND_WORDS: [RegExp, string][] = [
  [/\b(temp\w*|warm\w*|cold\w*|hot|cool\w*|degrees?)\b/i, "temperature"],
  [/\bhumid\w*\b/i, "humidity"],
  [/\b(gravity|sg|attenuat\w*)\b/i, "specific_gravity"],
  [/\b(co2|carbon dioxide)\b/i, "co2"],
  [/\bph\b/i, "ph"],
  [/\b(barometric|air pressure)\b/i, "pressure"],
  [/\b(vessel pressure|keg pressure|psi|kpa)\b/i, "vessel_pressure"],
  [/\b(bubbl\w*|airlock|activity)\b/i, "airlock_activity"],
  [/\b(lux|illuminance|light level)\b/i, "light"],
  [/\b(voltage|battery)\b/i, "voltage"],
];
const CONNECTIVITY_RE = /\b(online|offline|connect\w*|last seen|reporting|outage|gateway|stale)\b/i;
const OUTPUT_RE = /\b(alert\w*|led|leds|buzzer|indicator\w*|light|alarm\w*)\b/i;
const FAULT_RE = /\b(fault\w*|error\w*|broken|problem\w*)\b/i;
const MODE_RE = /\b(mode|manual|auto(?:matic)?)\b/i;
const HISTORY_RE =
  /\b(trend\w*|24\s*h\w*|today|history|average|mean|min\w*|max\w*|range|stable|steady|over the)\b/i;
const ALL_RE = /\b(both|all|each|every|compare\w*)\b/i;

/** Pulls the fenced JSON and the question out of the user message. */
export function parseMockPrompt(messages: readonly LlmMessage[]): {
  nodes: MockNode[];
  question: string;
} | null {
  const user = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const m = /<<<DEVICE_DATA_([0-9a-f]{32})>>>\n(.*)\n<<<END_DEVICE_DATA_\1>>>/.exec(user);
  if (m === null) return null;
  let data: { nodes?: MockNode[] };
  try {
    data = JSON.parse(m[2] ?? "") as { nodes?: MockNode[] };
  } catch {
    return null;
  }
  const q = user.split("Question from the signed-in user:\n")[1] ?? "";
  return { nodes: data.nodes ?? [], question: q };
}

/** Channel display name. */
function chName(c: { ch: number; label: string | null; kind: string }): string {
  return c.label === null ? c.kind.replace(/_/g, " ") : `${c.label} (${c.kind.replace(/_/g, " ")})`;
}

/** Builds the deterministic answer object for one question. */
export function mockAnswer(
  nodes: readonly MockNode[],
  question: string,
): {
  answer: string;
  supported: boolean;
  citations: { nodeId: string; fields: string[] }[];
} {
  const q = question.toLowerCase();
  // Which nodes: named (by name or ID) in the question, else all of them.
  const named = nodes.filter(
    (n) => q.includes(n.nodeId.toLowerCase()) || q.includes(n.name.toLowerCase()),
  );
  const targets = named.length > 0 && !ALL_RE.test(q) ? named : [...nodes];

  const kinds = KIND_WORDS.filter(([re]) => re.test(q)).map(([, k]) => k);
  const wantConn = CONNECTIVITY_RE.test(q);
  const wantOutputs = OUTPUT_RE.test(q);
  const wantFaults = FAULT_RE.test(q);
  const wantMode = MODE_RE.test(q);
  const wantHistory = HISTORY_RE.test(q);
  const generic = /\b(status|how is|how are|doing|summary|overview|reading\w*)\b/i.test(q);
  if (kinds.length === 0 && !wantConn && !wantOutputs && !wantFaults && !wantMode && !generic) {
    return {
      answer:
        "The data doesn't support that. I only have the latest readings, indicator and mode state, gateway status " +
        `and the last 24 hours of history for ${nodes.map((n) => `${n.name} (${n.nodeId})`).join(", ")}.`,
      supported: false,
      citations: [],
    };
  }

  const parts: string[] = [];
  const missing: string[] = [];
  const citations: { nodeId: string; fields: string[] }[] = [];
  for (const n of targets) {
    const fields = new Set<string>();
    const facts: string[] = [];
    const wanted = kinds.length > 0 ? kinds : generic ? null : [];
    const chans = (n.latest?.channels ?? []).filter(
      (c) => wanted === null || wanted.includes(c.kind),
    );
    for (const kind of wanted ?? []) {
      if (!(n.latest?.channels ?? []).some((c) => c.kind === kind))
        missing.push(`${kind.replace(/_/g, " ")} on ${n.name} (${n.nodeId})`);
    }
    if (chans.length > 0 && n.latest) {
      fields.add("latest");
      const vals = chans.map((c) =>
        c.status === "ok" && c.value !== null
          ? `${chName(c)} ${String(c.value)} ${c.unit}`
          : `${chName(c)} has a sensor fault`,
      );
      facts.push(
        `latest reading at ${n.latest.ts} (${String(n.latest.ageMinutes)} min ago): ${vals.join(", ")}`,
      );
    }
    if (wantHistory && n.history24h) {
      const hs = n.history24h.channels.filter((c) => wanted === null || wanted.includes(c.kind));
      if (hs.length > 0) {
        fields.add("history24h");
        facts.push(
          `over the last 24 h ${hs
            .map((c) =>
              c.min === null
                ? `${chName(c)} had no valid readings`
                : `${chName(c)} ranged ${String(c.min)} to ${String(c.max)} ${c.unit} (mean ${String(c.mean)})`,
            )
            .join(", ")}`,
        );
      }
    }
    if (wantConn || generic) {
      fields.add("connectivity");
      facts.push(`it is ${n.connectivity}${n.lastSeenAt ? `, last seen ${n.lastSeenAt}` : ""}`);
      if (n.gateway) {
        fields.add("gateway");
        facts.push(
          `its gateway is ${n.gateway.online ? "online" : "offline"} since ${n.gateway.since}`,
        );
      }
      if (wantConn && n.history24h && n.history24h.gaps.length > 0) {
        const g = n.history24h.gaps[0];
        if (g) {
          fields.add("history24h");
          facts.push(
            `the longest gap in the last 24 h was ${String(g.minutes)} min from ${g.from}`,
          );
        }
      }
    }
    if (wantOutputs) {
      fields.add("outputs");
      facts.push(
        n.outputs.length === 0
          ? "no indicators are reported"
          : `indicators: ${n.outputs.map((o) => `${o.label ?? `${o.kind} ${String(o.id)}`} ${o.state}`).join(", ")}`,
      );
    }
    if (wantMode) {
      fields.add("mode");
      facts.push(`mode is ${n.mode ?? "unknown"}`);
    }
    if (wantFaults || generic) {
      fields.add("faults");
      facts.push(
        n.faults.length === 0 ? "no faults are reported" : `faults: ${n.faults.join(", ")}`,
      );
    }
    if (facts.length > 0) {
      parts.push(`${n.name} (${n.nodeId}): ${facts.join("; ")}.`);
      citations.push({ nodeId: n.nodeId, fields: [...fields] });
    }
  }
  if (parts.length === 0) {
    return {
      answer: `The data doesn't support that. There is no ${missing.length > 0 ? missing.join(" or ") : "matching data"}.`,
      supported: false,
      citations: [],
    };
  }
  if (missing.length > 0) parts.push(`No data for ${missing.join(", ")}.`);
  return { answer: parts.join("\n"), supported: true, citations };
}

/** The mock provider. `delayMs` simulates latency (local stack). */
export class MockLlmProvider implements LlmProvider {
  readonly model: string;
  /** Last request seen (tests inspect the prompt the core built). */
  lastRequest: LlmRequest | null = null;
  calls = 0;
  private readonly delayMs: number;

  /** @param opts.model reported model ID @param opts.delayMs artificial latency */
  constructor(opts: { model?: string; delayMs?: number } = {}) {
    this.model = opts.model ?? MOCK_MODEL_ID;
    this.delayMs = opts.delayMs ?? 0;
  }

  /** Answers from the fenced data in the prompt. */
  async complete(req: LlmRequest): Promise<LlmResult> {
    this.calls++;
    this.lastRequest = req;
    if (this.delayMs > 0) {
      await new Promise((r) => {
        setTimeout(r, this.delayMs);
      });
    }
    const p = parseMockPrompt(req.messages);
    const out =
      p === null
        ? {
            answer: "The data doesn't support that. No device data was provided.",
            supported: false,
            citations: [],
          }
        : mockAnswer(p.nodes, p.question);
    const text = JSON.stringify(out);
    return {
      text,
      model: this.model,
      usage: {
        promptTokens: Math.ceil(req.messages.reduce((s, m) => s + m.content.length, 0) / 4),
        completionTokens: Math.ceil(text.length / 4),
      },
      attempts: 1,
    };
  }
}

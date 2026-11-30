/**
 * DEV-ONLY assistant for the mock API: answers `POST /assistant/chat` deterministically
 * from the signed-in user's simulated nodes (the same node list the dashboard shows), in
 * the real response shape. It stands in for the backend's retrieval + LLM so the chat page
 * can be developed and e2e-tested without a provider key. The real logic, prompt and
 * safety checks live in cloud/lambdas/core/assistant*.ts.
 */
import {
  ASSISTANT_SCOPE_MAX,
  AssistantRequest,
  AssistantResponse,
  NodeList,
} from "@autobrew/shared";
import type { MockApi } from "@autobrew/simulator";

/** Model ID reported by the dev mock. */
export const DEV_MOCK_MODEL = "autobrew-dev-mock";

type Summary = ReturnType<typeof NodeList.parse>["items"][number];

/** Quantity words → channel kind. */
const KINDS: [RegExp, string][] = [
  [/\b(temp\w*|warm\w*|cold\w*|hot|cool\w*)\b/i, "temperature"],
  [/\bhumid\w*\b/i, "humidity"],
  [/\b(gravity|sg)\b/i, "specific_gravity"],
  [/\b(bubbl\w*|airlock|activity)\b/i, "airlock_activity"],
  [/\bph\b/i, "ph"],
  [/\bco2\b/i, "co2"],
];
const GENERAL = /\b(status|how is|how are|doing|summary|online|offline|reading\w*|alert\w*)\b/i;

/** Mock response for one request (status + body), never throws on bad input. */
export function mockAssistantChat(
  api: MockApi,
  body: unknown,
  requestId: string,
): { status: number; body: unknown } {
  const p = AssistantRequest.safeParse(body);
  if (!p.success) {
    return {
      status: 400,
      body: {
        error: { code: "validation_failed", message: "Request failed validation.", requestId },
      },
    };
  }
  const list = NodeList.parse(api.handle({ method: "GET", path: "/nodes" }).body);
  const owned = list.items;
  const scope = p.data.nodeIds;
  if (scope?.some((id) => !owned.some((n) => n.nodeId === id))) {
    return {
      status: 404,
      body: { error: { code: "not_found", message: "Node not found.", requestId } },
    };
  }
  const nodes = (scope ? owned.filter((n) => scope.includes(n.nodeId)) : owned).slice(
    0,
    ASSISTANT_SCOPE_MAX,
  );
  return { status: 200, body: AssistantResponse.parse(answer(nodes, p.data.message)) };
}

/** Builds the answer. */
function answer(nodes: readonly Summary[], question: string) {
  const q = question.toLowerCase();
  const notSupported = (why: string) => ({
    answer: `The data doesn't support that. ${why}`,
    dataSufficient: false,
    citations: [],
    model: DEV_MOCK_MODEL,
  });
  if (nodes.length === 0) {
    return notSupported("There are no nodes on your account yet.");
  }
  const named = nodes.filter(
    (n) => q.includes(n.displayName.toLowerCase()) || q.includes(n.nodeId),
  );
  const targets = named.length > 0 && !/\b(both|all|each|every)\b/.test(q) ? named : nodes;
  const kinds = KINDS.filter(([re]) => re.test(q)).map(([, k]) => k);
  if (kinds.length === 0 && !GENERAL.test(q)) {
    return notSupported(
      "I only have the latest readings, alert state and the last 24 hours of history for your nodes.",
    );
  }

  const parts: string[] = [];
  const citations = [];
  for (const n of targets) {
    const chans = (n.latest?.channels ?? []).filter(
      (c) => kinds.length === 0 || kinds.includes(c.kind),
    );
    if (!n.latest || chans.length === 0) continue;
    const values = chans.map((c) => ({
      name: `${c.kind.replace(/_/g, " ")} (ch${String(c.ch)})`,
      value:
        c.status === "ok" && c.value !== null ? `${String(c.value)} ${c.unit}` : "sensor fault",
    }));
    parts.push(
      `${n.displayName} (${n.nodeId}): ${values.map((v) => `${v.name} ${v.value}`).join(", ")}, at ${n.latest.ts}. It is ${n.connectivity}.`,
    );
    citations.push({
      nodeId: n.nodeId,
      displayName: n.displayName,
      ts: n.latest.ts,
      fields: ["latest" as const, "connectivity" as const],
      values: [...values, { name: "Connectivity", value: n.connectivity }].slice(0, 16),
    });
  }
  if (parts.length === 0) {
    return notSupported(`None of the selected nodes report ${kinds.join(" or ")}.`);
  }
  return { answer: parts.join("\n"), dataSufficient: true, citations, model: DEV_MOCK_MODEL };
}

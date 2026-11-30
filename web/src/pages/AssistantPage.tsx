/**
 * Assistant: ask the read-only AI assistant about your own nodes (ADR-0005).
 *
 * Safety: the answer is UNTRUSTED model output. It is rendered only as React text (escaped,
 * never HTML or Markdown), the cited values shown under it come from the API's stored data,
 * and the page never stores questions or answers (React state only, cleared on sign-out
 * because the page unmounts). The assistant cannot change anything; commands stay on the
 * node page.
 */
import { useId, useState } from "react";
import type { SyntheticEvent } from "react";
import { Link, useSearchParams } from "react-router";
import { ASSISTANT_MESSAGE_MAX, NodeId } from "@autobrew/shared";
import { ApiClientError } from "../api/client";
import type { AssistantResponseDto } from "../api/endpoints";
import { useAskAssistant, useNodes } from "../api/queries";
import { Callout, ErrorState, Loading, PageTitle } from "../components/ui";
import { formatDateTime } from "../domain/format";

/** Max exchanges kept on screen. */
const MAX_HISTORY = 20;

/** One question and its answer. */
interface Exchange {
  readonly id: number;
  readonly question: string;
  readonly scopeName: string;
  readonly askedAt: string;
  readonly response: AssistantResponseDto;
}

/** Example questions shown as a hint. */
const EXAMPLES =
  "For example: What is the temperature of each fermenter? Was there an outage today?";

/** Friendly wording for the failures this page can hit. */
function friendlyFailure(err: unknown): { title: string; message: string } | null {
  if (!(err instanceof ApiClientError) || err.failure.kind !== "http") return null;
  const f = err.failure;
  if (f.status === 429) {
    return {
      title: "Too many questions",
      message: f.message || "Wait a few minutes and try again.",
    };
  }
  if (f.status === 503) {
    return {
      title: "The assistant is not available",
      message: f.message || "Try again later. Your nodes and readings are not affected.",
    };
  }
  if (f.status === 404) {
    return {
      title: "Node not found",
      message: "That node is no longer on your account. Choose another node and ask again.",
    };
  }
  return null;
}

export function AssistantPage() {
  const nodes = useNodes();
  const ask = useAskAssistant();
  const [params] = useSearchParams();
  const initialNode = params.get("node");
  const [scope, setScope] = useState<string>(
    initialNode !== null && NodeId.safeParse(initialNode).success ? initialNode : "all",
  );
  const [question, setQuestion] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [history, setHistory] = useState<Exchange[]>([]);
  const ids = { scope: useId(), q: useId(), hint: useId(), count: useId(), err: useId() };

  const items = nodes.data?.items ?? [];
  const nameOf = (nodeId: string): string =>
    items.find((n) => n.nodeId === nodeId)?.displayName ?? nodeId;

  /** Validates and sends the question. */
  function onSubmit(e: SyntheticEvent) {
    e.preventDefault();
    const text = question.trim();
    if (text.length === 0) {
      setInputError("Type a question first.");
      return;
    }
    if (text.length > ASSISTANT_MESSAGE_MAX) {
      setInputError(`Use at most ${String(ASSISTANT_MESSAGE_MAX)} characters.`);
      return;
    }
    setInputError(null);
    const nodeIds = scope === "all" ? undefined : [scope];
    const scopeName = scope === "all" ? "All my nodes" : nameOf(scope);
    ask.mutate(
      { message: text, ...(nodeIds ? { nodeIds } : {}) },
      {
        onSuccess: (response) => {
          setQuestion("");
          setHistory((h) =>
            [
              {
                id: (h[0]?.id ?? 0) + 1,
                question: text,
                scopeName,
                askedAt: new Date().toISOString(),
                response,
              },
              ...h,
            ].slice(0, MAX_HISTORY),
          );
        },
      },
    );
  }

  const friendly = ask.isError ? friendlyFailure(ask.error) : null;
  const describedBy = [ids.hint, ids.count, inputError ? ids.err : null].filter(Boolean).join(" ");

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <PageTitle title="Assistant">Assistant</PageTitle>
          <p>
            Ask about your nodes. Answers use your latest readings, alert state and the last 24
            hours of history. The assistant only reads data. It can't change modes, alerts or
            settings.
          </p>
        </div>
      </div>

      <section className="card stack" aria-labelledby="ask-title">
        <h2 id="ask-title">Ask a question</h2>
        {nodes.isSuccess && items.length === 0 ? (
          <Callout tone="info" title="No nodes yet">
            <p>
              The assistant answers from your nodes' data. <Link to="/nodes/claim">Add a node</Link>{" "}
              first.
            </p>
          </Callout>
        ) : null}
        <form className="form assistant-form" onSubmit={onSubmit} noValidate>
          <div className="field">
            <label htmlFor={ids.scope}>Nodes</label>
            <select
              id={ids.scope}
              name="scope"
              value={scope}
              onChange={(e) => {
                setScope(e.target.value);
              }}
            >
              <option value="all">All my nodes</option>
              {items.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.displayName}
                </option>
              ))}
              {scope !== "all" && !items.some((n) => n.nodeId === scope) ? (
                <option value={scope}>{scope}</option>
              ) : null}
            </select>
          </div>
          <div className="field">
            <label htmlFor={ids.q}>Question</label>
            <span id={ids.hint} className="hint">
              {EXAMPLES}
            </span>
            <textarea
              id={ids.q}
              name="question"
              rows={3}
              maxLength={ASSISTANT_MESSAGE_MAX}
              value={question}
              aria-invalid={inputError ? true : undefined}
              aria-describedby={describedBy}
              onChange={(e) => {
                setQuestion(e.target.value);
              }}
            />
            <span id={ids.count} className="small muted">
              {question.length} of {ASSISTANT_MESSAGE_MAX} characters
            </span>
            {inputError ? (
              <span id={ids.err} className="field-error">
                {inputError}
              </span>
            ) : null}
          </div>
          <div className="row">
            <button type="submit" className="button" disabled={ask.isPending}>
              {ask.isPending ? "Asking..." : "Ask"}
            </button>
          </div>
        </form>
        {ask.isPending ? (
          <Loading label="Reading your nodes and waiting for the answer..." />
        ) : null}
        {ask.isError ? (
          friendly ? (
            <Callout tone="critical" title={friendly.title} role="alert">
              <p>{friendly.message}</p>
            </Callout>
          ) : (
            <ErrorState error={ask.error} context="Couldn't get an answer" />
          )
        ) : null}
      </section>

      {history.length > 0 ? (
        <section className="stack" aria-labelledby="answers-title">
          <h2 id="answers-title">Answers</h2>
          <ol className="assistant-log">
            {history.map((x) => (
              <li key={x.id}>
                <ExchangeView exchange={x} />
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}

/** One question with its answer and the data it used. */
function ExchangeView({ exchange: x }: { exchange: Exchange }) {
  const r = x.response;
  return (
    <article className="card stack assistant-exchange" aria-label={`Answer to: ${x.question}`}>
      <div>
        <p className="small muted">
          You asked about {x.scopeName},{" "}
          <time dateTime={x.askedAt}>{formatDateTime(x.askedAt)}</time>
        </p>
        <p className="assistant-question">{x.question}</p>
      </div>
      {r.dataSufficient ? null : (
        <Callout tone="info" title="Not answered from your data">
          <p>Your nodes' data doesn't contain what this question needs.</p>
        </Callout>
      )}
      {/* Model output: plain React text only (escaped), line breaks kept by CSS. */}
      <p className="assistant-answer" data-testid="assistant-answer">
        {r.answer}
      </p>
      {r.citations.length > 0 ? (
        <div className="stack assistant-citations">
          <h3>Data used</h3>
          <ul className="assistant-cites">
            {r.citations.map((c) => (
              <li key={c.nodeId}>
                <p>
                  <Link to={`/nodes/${encodeURIComponent(c.nodeId)}`}>{c.displayName}</Link>{" "}
                  <span className="small muted mono">{c.nodeId}</span>
                </p>
                <p className="small muted">
                  Data from <time dateTime={c.ts}>{formatDateTime(c.ts)}</time>
                </p>
                {c.values.length > 0 ? (
                  <dl className="assistant-values">
                    {c.values.map((v, i) => (
                      <div key={`${v.name}-${String(i)}`}>
                        <dt>{v.name}</dt>
                        <dd>{v.value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="small muted">Model: {r.model}</p>
    </article>
  );
}

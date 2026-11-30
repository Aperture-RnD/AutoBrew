/**
 * Assistant page against the dev mock API: asks a question, shows the answer as escaped
 * plain text with the cited devices and values, the not-supported state, scoping from the
 * node page link, input validation, and clear errors when the assistant is unavailable.
 */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHandlers } from "../mocks/api/handlers";
import { mockControl } from "../mocks/control";
import { NODE_A, NODE_B, TEST_API, renderApp } from "./renderApp";

const server = setupServer(...createHandlers(TEST_API, mockControl, 0));
beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});
afterEach(() => {
  server.resetHandlers();
});
afterAll(() => {
  server.close();
});

const T = { timeout: 8_000 };

/** Types a question and submits it. */
async function askQuestion(text: string) {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Question", undefined, T), text);
  await user.click(screen.getByRole("button", { name: "Ask" }));
  return user;
}

describe("Assistant page", () => {
  it("answers about both nodes and lists the cited devices and values", async () => {
    await renderApp("/assistant");
    await screen.findByRole("option", { name: /Fermenter A/ }, T);
    await askQuestion("What is the temperature of each fermenter?");
    const answer = await screen.findByTestId("assistant-answer", undefined, T);
    expect(answer.textContent).toContain(NODE_A);
    expect(answer.textContent).toContain(NODE_B);
    const used = within(screen.getByRole("heading", { name: "Data used" }).parentElement!);
    expect(used.getByText(NODE_A)).toBeInTheDocument();
    expect(used.getAllByText(/degC$/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/^Model: /)).toBeInTheDocument();
  });

  it("shows the not-supported state for a question the data can't answer", async () => {
    await renderApp("/assistant");
    await askQuestion("What will the weather be tomorrow?");
    const answer = await screen.findByTestId("assistant-answer", undefined, T);
    expect(answer.textContent).toMatch(/^The data doesn't support that\./);
    expect(screen.getByText("Not answered from your data")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Data used" })).toBeNull();
  });

  it("is scoped to one node when opened from its page", async () => {
    await renderApp(`/assistant?node=${NODE_B}`);
    const select = await screen.findByLabelText("Nodes", undefined, T);
    expect((select as HTMLSelectElement).value).toBe(NODE_B);
    await askQuestion("What is the temperature?");
    const answer = await screen.findByTestId("assistant-answer", undefined, T);
    expect(answer.textContent).toContain(NODE_B);
    expect(answer.textContent).not.toContain(NODE_A);
  });

  it("renders model output as text, never as HTML", async () => {
    server.use(
      http.post(`${TEST_API}/assistant/chat`, () =>
        HttpResponse.json({
          answer: '<img src=x onerror="window.__xss=1"><b>bold</b> Fermenter A is fine.',
          dataSufficient: true,
          citations: [
            {
              nodeId: NODE_A,
              displayName: "<i>Fermenter A</i>",
              ts: "2026-11-30T10:00:00.000Z",
              fields: ["latest"],
              values: [{ name: "<u>temp</u>", value: "19.5 degC" }],
            },
          ],
          model: "test-model",
        }),
      ),
    );
    await renderApp("/assistant");
    await askQuestion("status?");
    const answer = await screen.findByTestId("assistant-answer", undefined, T);
    expect(answer.textContent).toContain('<img src=x onerror="window.__xss=1">');
    expect(answer.querySelector("img, b")).toBeNull();
    expect(document.querySelector(".assistant-cites i, .assistant-cites u")).toBeNull();
    expect((window as { __xss?: number }).__xss).toBeUndefined();
  });

  it("rejects an empty question without calling the API", async () => {
    await renderApp("/assistant");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Ask" }, T));
    expect(screen.getByText("Type a question first.")).toBeInTheDocument();
    expect(screen.getByLabelText("Question")).toHaveAttribute("aria-invalid", "true");
  });

  it("explains rate limiting and an unavailable assistant", async () => {
    server.use(
      http.post(`${TEST_API}/assistant/chat`, () =>
        HttpResponse.json(
          {
            error: {
              code: "rate_limited",
              message: "Too many questions. Wait a few minutes and try again.",
              requestId: "r1",
            },
          },
          { status: 429 },
        ),
      ),
    );
    await renderApp("/assistant");
    await askQuestion("status?");
    expect(await screen.findByText("Too many questions", undefined, T)).toBeInTheDocument();

    server.use(
      http.post(`${TEST_API}/assistant/chat`, () =>
        HttpResponse.json(
          {
            error: {
              code: "service_unavailable",
              message: "The assistant is not set up on this server yet.",
              requestId: "r2",
            },
          },
          { status: 503 },
        ),
      ),
    );
    await askQuestion("status?");
    expect(
      await screen.findByText("The assistant is not available", undefined, T),
    ).toBeInTheDocument();
    expect(screen.getByText("The assistant is not set up on this server yet.")).toBeInTheDocument();
  });
});

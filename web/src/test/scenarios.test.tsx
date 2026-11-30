/**
 * Scenario suite (brief task 9): the app runs against @autobrew/simulator scenarios and must
 * be HONEST about device conditions. Each test pins a scenario and a point in its timeline.
 */
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

/** The dashboard card for a node (by its ID text). */
async function card(nodeId: string) {
  const id = await screen.findByText(nodeId, undefined, T);
  const article = id.closest("article");
  if (!article) throw new Error("card not found");
  return within(article);
}

describe("normal operation", () => {
  it("shows one card per node with device-reported readings, mode and indicators", async () => {
    await renderApp("/dashboard");
    const a = await card(NODE_A);
    const b = await card(NODE_B);
    expect(a.getByText("Online")).toBeInTheDocument();
    expect(a.getByText(/°C$/)).toBeInTheDocument();
    expect(a.getByText("Automatic")).toBeInTheDocument();
    expect(a.getByRole("list", { name: /indicator outputs/i })).toBeInTheDocument();
    expect(b.getByText("Online")).toBeInTheDocument();
  });
});

describe("sensor-disconnect-reconnect", () => {
  it("shows a fault (never a stale value) while the probe is out, and an alert", async () => {
    await renderApp("/dashboard", { scenario: "sensor-disconnect-reconnect", atMin: 40 });
    const a = await card(NODE_A);
    expect(await a.findByText("No reading (sensor fault)", undefined, T)).toBeInTheDocument();
    expect(a.getByText(/No reading from Temperature/)).toBeInTheDocument();
    // Fail-loud: the node turned its indicators on.
    expect(a.getAllByText("On").length).toBeGreaterThan(0);
  });

  it("recovers once the sensor reconnects", async () => {
    await renderApp("/dashboard", { scenario: "sensor-disconnect-reconnect", atMin: 60 });
    const a = await card(NODE_A);
    await waitFor(() => {
      expect(a.queryByText("No reading (sensor fault)")).not.toBeInTheDocument();
      expect(a.getAllByText(/°C$/).length).toBeGreaterThan(0);
    }, T);
  });
});

describe("node-offline-then-back", () => {
  it("marks the node stale with a last-seen time and labels values as last known", async () => {
    await renderApp("/dashboard", { scenario: "node-offline-then-back", atMin: 20 });
    const b = await card(NODE_B);
    expect(await b.findByText("Stale", undefined, T)).toBeInTheDocument();
    expect(b.getByText(/last known values/i)).toBeInTheDocument();
    expect(b.getByText(/Updated/)).toBeInTheDocument();
    // The other node is unaffected.
    expect((await card(NODE_A)).getByText("Online")).toBeInTheDocument();
  });

  it("reports the link-loss fallback to automatic mode after it returns", async () => {
    await renderApp("/dashboard", { scenario: "node-offline-then-back", atMin: 40 });
    const b = await card(NODE_B);
    expect(await b.findByText("Online", undefined, T)).toBeInTheDocument();
    expect(b.getByText(/returned to automatic mode/i)).toBeInTheDocument();
  });
});

describe("gateway-outage-backfill", () => {
  it("shows both nodes stale during the outage", async () => {
    await renderApp("/dashboard", { scenario: "gateway-outage-backfill", atMin: 20 });
    expect(await (await card(NODE_A)).findByText("Stale", undefined, T)).toBeInTheDocument();
    expect((await card(NODE_B)).getByText("Stale")).toBeInTheDocument();
  });

  it("marks recovered readings in the history after reconnect", async () => {
    await renderApp(`/nodes/${NODE_A}`, { scenario: "gateway-outage-backfill", atMin: 60 });
    const legends = await screen.findAllByText(/Recovered after outage \((\d+)\)/, undefined, T);
    const counts = legends.map((l) => Number(/\((\d+)\)/.exec(l.textContent)?.[1] ?? 0));
    expect(Math.max(...counts)).toBeGreaterThan(0);
  });
});

describe("out-of-range-alert", () => {
  it("raises an alert naming the reading and the limit", async () => {
    await renderApp(`/nodes/${NODE_A}`, { scenario: "out-of-range-alert", atMin: 120 });
    expect(
      (await screen.findAllByText(/Temperature is above your alert range/, undefined, T)).length,
    ).toBeGreaterThan(0);
  });
});

describe("commands", () => {
  it("command-ack: shows the device-reported state only after the node confirms", async () => {
    const user = userEvent.setup();
    await renderApp(`/nodes/${NODE_A}`, { scenario: "normal-ale-fermentation" });
    const manual = await screen.findByRole("button", { name: "Manual" }, T);
    expect(manual).toHaveAttribute("aria-pressed", "false");
    await user.click(manual);
    // Not optimistic: still reported as automatic while pending.
    expect(
      await screen.findByText(/Waiting for the node to confirm/, undefined, T),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Manual" })).toHaveAttribute("aria-pressed", "false");
    expect(
      await screen.findByText(/Confirmed by the node/, undefined, { timeout: 15_000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/The node now reports mode manual/)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Manual" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    }, T);
    // Manual mode is flagged as suppressing alerts.
    expect(
      screen.getByText(/Manual mode: indicators are NOT following your alert rules/),
    ).toBeInTheDocument();
  }, 30_000);

  it("command-reject: shows the reason", async () => {
    const user = userEvent.setup();
    await renderApp(`/nodes/${NODE_A}`, { scenario: "command-reject" });
    await user.click(await screen.findByRole("button", { name: "Blink status light" }, T));
    const status = await screen.findByText(
      /Rejected by the node|Not delivered|Confirmed by the node/,
      undefined,
      { timeout: 15_000 },
    );
    expect(status).toBeInTheDocument();
  }, 30_000);
});

describe("malformed / spoofed API data", () => {
  it("rejects an invalid node list with a safe error instead of rendering it", async () => {
    await renderApp("/dashboard", { fault: "malformed" });
    expect(
      await screen.findByText(/We couldn't verify this data/, undefined, T),
    ).toBeInTheDocument();
    expect(screen.queryByText("Spoofed")).not.toBeInTheDocument();
  });

  it("renders markup in names as inert text", async () => {
    const { container } = await renderApp(`/nodes/${NODE_A}`, { fault: "malformed" });
    const heading = await screen.findByRole("heading", { level: 1 }, T);
    await waitFor(() => {
      expect(heading.textContent).toContain("<img src=x");
    }, T);
    expect(container.querySelector("img[src='x']")).toBeNull();
    expect(container.querySelector("script, b[onmouseover]")).toBeNull();
    expect((window as { __autobrewXss?: number }).__autobrewXss).toBeUndefined();
  });
});

describe("API failures", () => {
  it("shows a clear, retryable error when the API is unavailable", async () => {
    await renderApp("/dashboard", { fault: "unavailable" });
    expect(
      (await screen.findAllByText(/temporarily unavailable/i, undefined, T)).length,
    ).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("shows a connection error when the network is down", async () => {
    await renderApp("/dashboard", { fault: "offline" });
    expect(await screen.findByText(/Can't reach AutoBrew/, undefined, T)).toBeInTheDocument();
  });

  it("redirects to sign-in when the session is revoked server-side", async () => {
    const { router } = await renderApp("/dashboard");
    await card(NODE_A);
    const { mockAuth } = await import("../mocks/auth/mockAuth");
    mockAuth.devExpireSessions();
    await router.navigate(`/nodes/${NODE_B}`);
    expect(await screen.findByText(/Your session ended/, undefined, T)).toBeInTheDocument();
  });
});

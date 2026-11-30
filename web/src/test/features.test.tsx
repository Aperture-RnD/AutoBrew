/**
 * Runtime feature flags and phase 2D-2 UI wiring:
 *  - `features.mfa` (ADR-0009): OFF hides every TOTP path (account enrolment, the sign-in
 *    code step) and makes no MFA API calls; ON shows them. Both states are tested.
 *  - Node detail shows the bound gateway's connectivity (ADR-0010 gateway summary).
 */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mockAuth } from "../mocks/auth/mockAuth";
import { createHandlers } from "../mocks/api/handlers";
import { mockControl } from "../mocks/control";
import { NODE_A, TEST_API, renderApp } from "./renderApp";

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

describe("features.mfa", () => {
  it("OFF (default): the account page has no two-factor section and never asks the IdP", async () => {
    const isTotpEnabled = vi.spyOn(mockAuth, "isTotpEnabled");
    await renderApp("/account");
    expect(await screen.findByRole("heading", { level: 1, name: "Account" }, T)).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Two-factor authentication" })).toBeNull();
    expect(screen.queryByRole("button", { name: /two-factor/i })).toBeNull();
    expect(isTotpEnabled).not.toHaveBeenCalled();
  });

  it("ON: the account page offers TOTP enrolment", async () => {
    await renderApp("/account", { features: { mfa: true } });
    expect(
      await screen.findByRole("heading", { name: "Two-factor authentication" }, T),
    ).toBeVisible();
    expect(
      await screen.findByRole("button", { name: "Set up two-factor authentication" }, T),
    ).toBeVisible();
  });

  it("OFF: a sign-in that asks for a TOTP code is refused, no code field is shown", async () => {
    vi.spyOn(mockAuth, "signIn").mockResolvedValue({ kind: "totpRequired" });
    await renderApp("/login", { signedIn: false });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email", undefined, T), "brewer@example.test");
    await user.type(screen.getByLabelText("Password"), "not-a-real-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert", undefined, T)).toHaveTextContent(/isn't supported yet/);
    expect(screen.queryByLabelText("Authentication code")).toBeNull();
  });

  it("ON: the same sign-in continues to the TOTP code step", async () => {
    vi.spyOn(mockAuth, "signIn").mockResolvedValue({ kind: "totpRequired" });
    await renderApp("/login", { signedIn: false, features: { mfa: true } });
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email", undefined, T), "brewer@example.test");
    await user.type(screen.getByLabelText("Password"), "not-a-real-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByLabelText("Authentication code", undefined, T)).toBeVisible();
  });
});

describe("gateway summary on node detail (ADR-0010)", () => {
  it("shows the bound gateway online", async () => {
    await renderApp(`/nodes/${NODE_A}`);
    await waitFor(() => {
      expect(screen.getByTestId("gateway-status")).toHaveTextContent(/Gateway online/);
    }, T);
  });

  it("shows the gateway offline during an outage and explains the backfill", async () => {
    await renderApp(`/nodes/${NODE_A}`, { scenario: "gateway-outage-backfill", atMin: 20 });
    await waitFor(() => {
      expect(screen.getByTestId("gateway-status")).toHaveTextContent(/Gateway offline/);
    }, T);
    expect(screen.getByText(/Your gateway is offline/)).toBeVisible();
  });
});

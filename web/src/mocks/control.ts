/**
 * DEV-ONLY mock backend runtime: THE DATA-SOURCE SEAM.
 *
 * Device data comes from `@autobrew/simulator`'s `createMockApi`, which runs a seeded
 * scenario and serves API DTOs rendered by the same shared storage/view functions the real
 * backend uses. This module adds only what the simulator deliberately leaves out:
 *  - auth (the bearer token is verified against the dev mock identity provider),
 *  - one simulated backend per signed-in user (the demo account owns the fleet; new
 *    accounts start empty and claim nodes with the fake label codes),
 *  - HTTP-level faults the device simulator can't express (API unavailable / network
 *    offline / malformed or spoofed response bodies),
 *  - a scenario timeline aligned with the wall clock, so "updated 2 minutes ago" is true.
 *
 * Time model: the simulation runs on a manual clock that we advance to `Date.now()` before
 * every request. A scenario "starts" `elapsedMs` before now; jumping ahead rebuilds the
 * (deterministic) simulation with an earlier start, so sim time always equals wall time.
 */
import {
  SCENARIO_NAMES,
  createMockApi,
  getScenario,
  type MockApi,
  type MockResponse,
  type SimLabel,
} from "@autobrew/simulator";
import { mockAssistantChat } from "./assistant";
import { DEMO_USER_ID, mockAuth } from "./auth/mockAuth";

/** HTTP-level faults injected in front of the simulated API. */
export const API_FAULTS = ["none", "unavailable", "offline", "malformed"] as const;
export type ApiFault = (typeof API_FAULTS)[number];

export const DEFAULT_SCENARIO = "normal-ale-fermentation";
export const DEFAULT_SEED = 42;
/** Default time into the scenario: enough simulated history for the charts. */
export const DEFAULT_ELAPSED_MS = 6 * 3_600_000;

export interface ScenarioOption {
  readonly name: string;
  readonly title: string;
  readonly description: string;
}

/** Scenario list for the dev picker, straight from the simulator library. */
export const scenarioOptions: readonly ScenarioOption[] = SCENARIO_NAMES.map((name) => {
  const s = getScenario(name);
  return { name, title: s.title, description: s.description };
});

/** Parses durations like `90s`, `40m`, `6h`, `2d` (used by `?at=` and the picker). */
export function parseDuration(text: string): number | null {
  const m = /^(\d{1,6})(s|m|h|d)$/.exec(text.trim());
  if (!m) return null;
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
  return Number(m[1]) * unit;
}

/** A request as seen by the mock layer. */
export interface MockHttpRequest {
  readonly method: string;
  /** Path below the API base, e.g. `/nodes/n-…/history`. */
  readonly path: string;
  readonly query: Record<string, string>;
  readonly body: unknown;
  readonly authorization: string | null;
}

export type MockHttpResponse = MockResponse | { readonly networkError: true };

interface UserState {
  api: MockApi;
  /** Node IDs this user has claimed (kept across rebuilds). */
  claimed: Set<string>;
  /** Last settings per node (replayed after rebuilds). */
  settings: Map<string, unknown>;
}

let requestCounter = 0;
/** Uniform error body (same shape as the real API). */
function apiError(status: number, code: string, message: string): MockResponse {
  return {
    status,
    body: { error: { code, message, requestId: `dev-${String(++requestCounter)}` } },
  };
}

class MockControl {
  scenario = DEFAULT_SCENARIO;
  seed = DEFAULT_SEED;
  apiFault: ApiFault = "none";
  /** Wall time at which the scenario timeline started. */
  startMs = Date.now() - DEFAULT_ELAPSED_MS;
  readonly #users = new Map<string, UserState>();
  readonly #listeners = new Set<() => void>();
  /** Bumped on every change (React `useSyncExternalStore` snapshot). */
  version = 0;

  /** Milliseconds into the scenario. */
  elapsedMs(now: number = Date.now()): number {
    return now - this.startMs;
  }

  /** Fake label values (claim codes, passkeys) for the dev panel. Never real values. */
  labels(): readonly SimLabel[] {
    return this.#userState(DEMO_USER_ID).api.labels;
  }

  /** Selects a scenario (and optionally how far into it to start). */
  select(name: string, elapsedMs: number = DEFAULT_ELAPSED_MS): void {
    if (!SCENARIO_NAMES.includes(name)) return;
    this.scenario = name;
    this.startMs = Date.now() - elapsedMs;
    this.#rebuild();
  }

  /** Jumps the scenario timeline forward without touching the wall clock. */
  advance(ms: number): void {
    this.startMs -= ms;
    this.#rebuild();
  }

  /** Sets the HTTP-level fault. */
  setApiFault(fault: ApiFault): void {
    this.apiFault = fault;
    this.#emit();
  }

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #emit(): void {
    this.version++;
    for (const l of this.#listeners) l();
  }

  /** Creates a deterministic simulated backend for one user at the current timeline. */
  #createApi(claimed: "all" | readonly string[]): MockApi {
    return createMockApi({
      scenario: this.scenario,
      seed: this.seed,
      startMs: this.startMs,
      clock: { kind: "manual" },
      claimed,
    });
  }

  #userState(userId: string): UserState {
    let u = this.#users.get(userId);
    if (!u) {
      const demo = userId === DEMO_USER_ID;
      const api = this.#createApi(demo ? "all" : []);
      u = { api, claimed: new Set(api.store.owned.keys()), settings: new Map() };
      this.#users.set(userId, u);
    }
    return u;
  }

  /** Rebuilds every user's simulation for the new timeline, keeping claims and settings. */
  #rebuild(): void {
    for (const u of this.#users.values()) {
      u.api = this.#createApi([...u.claimed]);
      u.api.advanceTo(Date.now());
      for (const [nodeId, body] of u.settings) {
        u.api.handle({ method: "PATCH", path: `/nodes/${nodeId}/settings`, body });
      }
    }
    this.#emit();
  }

  /** Handles one API request (called by the MSW handler). Never throws. */
  handle(req: MockHttpRequest): MockHttpResponse {
    try {
      if (this.apiFault === "offline") return { networkError: true };
      if (this.apiFault === "unavailable") {
        return apiError(503, "service_unavailable", "AutoBrew is temporarily unavailable.");
      }
      const token = /^Bearer (\S{1,4096})$/.exec(req.authorization ?? "")?.[1];
      const userId = token ? mockAuth.verifyAccessToken(token) : null;
      if (!userId) return apiError(401, "unauthorized", "Authentication required.");

      const u = this.#userState(userId);
      u.api.advanceTo(Date.now());
      if (req.method === "POST" && req.path.replace(/\/+$/, "") === "/assistant/chat") {
        // Read-only assistant stand-in (mocks/assistant.ts): answers from this user's nodes.
        return mockAssistantChat(u.api, req.body, `dev-${String(++requestCounter)}`);
      }
      const res = u.api.handle({
        method: req.method,
        path: req.path,
        query: req.query,
        body: req.body,
      });
      this.#track(u, req, res);
      return this.apiFault === "malformed" ? corrupt(req, res) : res;
    } catch (err) {
      console.error(JSON.stringify({ event: "mock_api_internal_error", message: String(err) }));
      return apiError(500, "internal", "Internal error.");
    }
  }

  /** Remembers claims, releases and settings so a timeline rebuild keeps them. */
  #track(u: UserState, req: MockHttpRequest, res: MockResponse): void {
    const seg = req.path.split("/").filter(Boolean);
    if (res.status >= 300) return;
    if (req.method === "POST" && seg[1] === "claim") {
      const id = (res.body as { nodeId?: unknown } | null)?.nodeId;
      if (typeof id === "string") u.claimed.add(id);
    } else if (req.method === "DELETE" && seg.length === 2 && seg[1]) {
      u.claimed.delete(seg[1]);
      u.settings.delete(seg[1]);
    } else if (req.method === "PATCH" && seg[2] === "settings" && seg[1]) {
      u.settings.set(seg[1], res.body);
    }
  }
}

/**
 * The `malformed` fault: node lists gain an unknown field and an impossible reading (must
 * fail schema validation); node detail stays VALID but carries markup in user-controlled
 * text (must render as inert text); history points get an invalid `src`.
 */
function corrupt(req: MockHttpRequest, res: MockResponse): MockResponse {
  if (
    res.status !== 200 ||
    req.method !== "GET" ||
    typeof res.body !== "object" ||
    res.body === null
  )
    return res;
  const seg = req.path.split("/").filter(Boolean);
  const body = structuredClone(res.body) as Record<string, unknown>;
  if (seg.length === 1 && Array.isArray(body["items"]) && body["items"].length > 0) {
    const [first, ...rest] = body["items"] as Record<string, unknown>[];
    body["items"] = [{ ...first, heaterOn: true, displayName: "Spoofed" }, ...rest];
    return { status: 200, body };
  }
  if (seg.length === 2) {
    const markup = '<img src=x onerror="window.__autobrewXss=1">Ale fermenter';
    const settings = body["settings"] as Record<string, unknown>;
    body["displayName"] = markup;
    body["settings"] = {
      ...settings,
      displayName: markup,
      channelLabels: [{ ch: 0, label: "<b onmouseover=x>Wort</b>" }],
    };
    return { status: 200, body };
  }
  if (seg[2] === "history" && Array.isArray(body["items"]) && body["items"].length > 0) {
    const [first, ...rest] = body["items"] as Record<string, unknown>[];
    body["items"] = [{ ...first, src: "spoofed" }, ...rest];
    return { status: 200, body };
  }
  return res;
}

export const mockControl = new MockControl();
export type { MockControl };

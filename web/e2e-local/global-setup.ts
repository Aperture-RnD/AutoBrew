/**
 * Global setup for `npm run test:e2e:local`. Needs `npm run local:up` (containers + seed).
 * Starts whatever else is missing and stops only what it started:
 *  - the local API (`npm run local:api`) when nothing listens on 8443;
 *  - the rule-bridge + simulated gateway (`local:bridge`, `local:sim`) when the demo
 *    user's node B is not reporting live with its gateway online. Run either BOTH of them
 *    yourself or neither: a second process with the same MQTT identity (svc.rule-bridge,
 *    the gateway) takes over the first one's session.
 * The web app itself is built and served over HTTPS by Playwright's `webServer`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { connect } from "node:net";
import path from "node:path";
import { COGNITO, accessToken, api, httpsJson, repoRoot, seedSecrets } from "./local";

const NODE_B = "n-51a0000000000002";

/** True when something accepts TCP connections on 127.0.0.1:port. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host: "127.0.0.1", port });
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => {
      resolve(false);
    });
  });
}

/** Starts a repo script with Node (no shell); output is discarded (it may name local IDs). */
function start(script: string, args: string[] = []): ChildProcess {
  return spawn(process.execPath, [path.join(repoRoot, script), ...args], {
    cwd: repoRoot,
    stdio: "ignore",
    windowsHide: true,
  });
}

/**
 * Starts the rule-bridge and resolves once it has subscribed (its structured log line
 * `"msg":"subscribed"`), so retained messages are processed before anything else
 * publishes. Its output is parsed for that one field only, never printed, and drained
 * afterwards so a full pipe can't stall the bridge.
 */
function startBridge(ms: number): Promise<ChildProcess> {
  const p = spawn(process.execPath, [path.join(repoRoot, "cloud/local/rule-bridge/main.ts")], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    let buf = "";
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      p.kill();
      reject(new Error("timed out waiting for the rule-bridge to subscribe"));
    }, ms);
    p.stdout.on("data", (c: Buffer) => {
      if (done) return; // drained and discarded
      buf += c.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        let msg: unknown;
        try {
          msg = (JSON.parse(line) as { msg?: unknown }).msg;
        } catch {
          continue;
        }
        if (msg === "subscribed") {
          done = true;
          clearTimeout(timer);
          resolve(p);
          return;
        }
      }
    });
    p.once("exit", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error("the rule-bridge exited during startup"));
    });
  });
}

/** Polls `fn` every second until true or `ms` elapse. */
async function waitFor(fn: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  for (let t = 0; t < ms; t += 1_000) {
    if (await fn().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Playwright global setup; returns the teardown. */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const health = await httpsJson(`${COGNITO}/health`).catch(() => null);
  if (health?.status !== 200) {
    throw new Error(
      "cognito-local TLS proxy not reachable on https://localhost:9229: run npm run local:up",
    );
  }
  const started: ChildProcess[] = [];
  /** Stops what this setup started, newest first (sim → bridge → API). */
  const stopAll = async () => {
    for (const p of [...started].reverse()) {
      p.kill();
      await new Promise((r) => setTimeout(r, 3_000));
    }
  };
  try {
    if (!(await listening(8443))) {
      started.push(start("cloud/local/api-server/main.ts"));
      await waitFor(() => listening(8443), 30_000, "the local API");
    }
    const demo = seedSecrets().demoUser;
    const token = await accessToken(demo.email, demo.password);
    /** Node B's reporting and gateway state as the API sees it. */
    const state = async () => {
      const r = await api("GET", `/nodes/${NODE_B}`, token);
      const b = r.body as {
        connectivity?: string;
        lastSeenAt?: string | null;
        gateway?: { online?: boolean } | null;
      } | null;
      // "Online" alone can be stale (the API keeps a node online for a grace period after
      // its last report), so also require a report within the last 45 s (interval: 30 s).
      const fresh =
        typeof b?.lastSeenAt === "string" && Date.now() - Date.parse(b.lastSeenAt) < 45_000;
      return { fresh: fresh && b.connectivity === "online", gateway: b?.gateway?.online === true };
    };
    // Live = node B reporting AND its gateway announced online (a running bridge + sim).
    const live = async () => {
      const s = await state();
      return s.fresh && s.gateway;
    };
    // A sim that was just (re)started needs one report interval (30 s) to show up.
    const alreadyLive = await waitFor(live, 35_000, "live").then(
      () => true,
      () => false,
    );
    if (!alreadyLive) {
      // Let the bridge take the broker's retained gateway status first: a retained Last
      // Will has no ts and is stamped with its receive time, so it must be ingested BEFORE
      // the sim announces `online` (same race as the api-local flake).
      started.push(await startBridge(60_000));
      await new Promise((r) => setTimeout(r, 3_000));
      const simArgs = ["--scenario", "normal-ale-fermentation", "--speed", "1", "--duration", "2h"];
      let sim = start("cloud/local/sim-gateway/main.ts", simArgs);
      started.push(sim);
      // The bridge's persistent session may still hold a backlog (e.g. after
      // `npm run test:local`, which publishes many messages while no bridge runs). Until it
      // is drained, the sim's messages wait behind it, and a queued Last Will can be
      // stamped AFTER the sim's `online`. Fresh telemetry proves the backlog is drained; if
      // the gateway still shows offline then, reconnect the sim so it announces `online`
      // again (at most twice).
      let reconnects = 0;
      await waitFor(
        async () => {
          const s = await state();
          if (s.fresh && s.gateway) return true;
          if (s.fresh && !s.gateway && reconnects < 2) {
            reconnects++;
            sim.kill();
            await new Promise((r) => setTimeout(r, 3_000));
            sim = start("cloud/local/sim-gateway/main.ts", simArgs);
            started.push(sim);
          }
          return false;
        },
        300_000,
        "live telemetry from the simulated gateway",
      );
    }
  } catch (err) {
    await stopAll();
    throw err;
  }
  // Stop in reverse order (sim → bridge → API) and give the bridge time to store the
  // gateway's Last Will, so the next run sees an honest "gateway offline".
  return stopAll;
}

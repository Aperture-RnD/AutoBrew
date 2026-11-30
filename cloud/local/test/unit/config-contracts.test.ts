// SPDX-License-Identifier: UNLICENSED
/**
 * Drift guards between tracked local-stack config and the contracts it mirrors:
 * broker ACL ↔ IoT policy (docs/architecture.md), broker packet cap ↔ shared wire cap,
 * dev fleet ↔ simulator FLEET_IDS. Plus small pure pieces (claim codes, DLQ, SET builder).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_WIRE_PAYLOAD_BYTES } from "@autobrew/shared";
import { FLEET_IDS } from "@autobrew/simulator";
import { describe, expect, it } from "vitest";
import { REPO_ROOT, loadFleet } from "../../lib/env.ts";
import { assertLoopbackEndpoint } from "../../lib/dynamo.ts";
import { PREVIEW_BYTES, toDlqEntry } from "../../rule-bridge/dlq.ts";
import { buildSet } from "../../../lambdas/adapters/aws/dynamo-ingest-store.ts";
import {
  generateClaimCode,
  hashClaimCode,
  verifyClaimCode,
} from "../../../lambdas/core/claim-code.ts";

const read = (p: string): string => readFileSync(join(REPO_ROOT, p), "utf8");

describe("broker ACL mirrors the per-gateway IoT policy", () => {
  const acl = read("cloud/local/mosquitto/acl");
  const policy = read("docs/architecture.md");

  /** Policy resources for Publish (topic/...) and Subscribe (topicfilter/...) → MQTT filters. */
  const policyTopics = (prefix: "topic" | "topicfilter"): string[] =>
    [
      ...policy.matchAll(
        new RegExp(
          `:${prefix}/(autobrew/v1/gw/\\$\\{iot:Connection\\.Thing\\.ThingName\\}[^"]+)"`,
          "g",
        ),
      ),
    ].map((m) =>
      (m[1] ?? "").replace("${iot:Connection.Thing.ThingName}", "%u").replace(/\/\*\//g, "/+/"),
    );

  it("gateway write patterns == policy iot:Publish resources", () => {
    const writes = [...acl.matchAll(/^pattern write (\S+)$/gm)].map((m) => m[1]).sort();
    // Publish + Receive both use `topic/`; Receive is the `cmd` one (read side).
    const publish = policyTopics("topic")
      .filter((t) => !t.endsWith("/cmd"))
      .sort();
    expect(writes).toEqual(publish);
  });

  it("gateway read pattern == policy iot:Subscribe filter (own cmd topics only)", () => {
    const reads = [...acl.matchAll(/^pattern read (\S+)$/gm)].map((m) => m[1]);
    expect(reads).toEqual(policyTopics("topicfilter"));
    expect(reads).toEqual(["autobrew/v1/gw/%u/node/+/cmd"]);
  });

  it("no gateway pattern grants another gateway's namespace or a bare wildcard", () => {
    for (const m of acl.matchAll(/^pattern \w+ (\S+)$/gm))
      expect(m[1]).toMatch(/^autobrew\/v1\/gw\/%u\//);
    expect(acl).not.toMatch(/^topic \w+ #$/m);
    expect(acl).not.toMatch(/^pattern \w+ autobrew\/v1\/gw\/\+/m);
  });

  it("only svc.api may publish commands", () => {
    const blocks = acl.split(/^user /m).slice(1);
    const writers = blocks
      .filter((b) => /^topic write \S+\/cmd$/m.test(b))
      .map((b) => b.split(/\s/)[0]);
    expect(writers).toEqual(["svc.api"]);
  });
});

describe("broker config", () => {
  const conf = read("cloud/local/mosquitto/mosquitto.conf");
  it("caps packets at MAX_WIRE_PAYLOAD_BYTES", () => {
    expect(/^max_packet_size (\d+)$/m.exec(conf)?.[1]).toBe(String(MAX_WIRE_PAYLOAD_BYTES));
  });
  it("is mTLS-only: no plain listener, no anonymous, cert identity, TLS >= 1.2", () => {
    expect([...conf.matchAll(/^listener (\d+)/gm)].map((m) => m[1])).toEqual(["8883"]);
    for (const line of [
      "allow_anonymous false",
      "require_certificate true",
      "use_identity_as_username true",
      "use_username_as_clientid true",
      "tls_version tlsv1.2",
    ]) {
      expect(conf).toMatch(new RegExp(`^${line}$`, "m"));
    }
    expect(conf).not.toMatch(/^password_file/m);
  });
  it("compose binds every port to loopback except 8883", () => {
    const compose = read("docker-compose.yml");
    const ports = [...compose.matchAll(/^\s+- "([^"]+:\d+:\d+)"$/gm)].map((m) => m[1] ?? "");
    expect(ports.length).toBeGreaterThan(0);
    for (const p of ports) {
      if (p.endsWith(":8883:8883")) continue;
      expect(p.startsWith("127.0.0.1:")).toBe(true);
    }
    expect(ports.some((p) => /:1883$/.test(p))).toBe(false); // plain MQTT never published
    // Every image pinned by digest.
    for (const m of compose.matchAll(/^\s+image: (\S+)$/gm))
      expect(m[1]).toMatch(/@sha256:[0-9a-f]{64}$/);
  });
});

describe("dev fleet mirrors the simulator fleet", () => {
  it("has the simulator gateways and bindings", () => {
    const fleet = loadFleet();
    const byGw = Object.fromEntries(
      fleet.gateways.map((g) => [g.gatewayId, g.nodes.map((n) => n.nodeId).sort()]),
    );
    expect(byGw).toEqual({
      [FLEET_IDS.gateway]: [FLEET_IDS.nodeA, FLEET_IDS.nodeB, FLEET_IDS.nodeC].sort(),
      [FLEET_IDS.rogueGateway]: [],
    });
    // The spoof tests rely on this node NOT being provisioned.
    expect(JSON.stringify(fleet)).not.toContain(FLEET_IDS.unknownNode);
  });
});

describe("claim codes", () => {
  it("generates 80-bit Crockford codes and verifies them in constant time", async () => {
    const code = generateClaimCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    const h = await hashClaimCode(code);
    expect(h).toMatch(/^scrypt\$N=16384,r=8,p=1\$/);
    expect(await verifyClaimCode(code.toLowerCase(), h)).toBe(true); // normalized
    expect(await verifyClaimCode(generateClaimCode(), h)).toBe(false);
    expect(await verifyClaimCode(code, h.replace("N=16384", "N=2"))).toBe(false); // tampered cost
    expect(await verifyClaimCode("nonsense", h)).toBe(false);
  });
});

describe("DLQ entries", () => {
  it("are bounded and redacted", () => {
    const fakeKey = `AKIA${"Q".repeat(16)}`; // generated at runtime, not a real credential
    const payload = Buffer.from(`{"note":"${fakeKey}","pad":"${"x".repeat(5_000)}"}`);
    const e = toDlqEntry(
      { topic: "autobrew/v1/gw/x/status", payload, receivedAtMs: Date.now() },
      { reason: "schema", detail: [] },
    );
    expect(e.payloadBytes).toBe(payload.byteLength);
    expect(e.payloadPreview.length).toBeLessThanOrEqual(PREVIEW_BYTES);
    expect(e.payloadPreview).not.toContain(fakeKey);
    expect(e.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("DynamoDB adapter helpers", () => {
  it("uses placeholders for every attribute name (reserved words like status/ts)", () => {
    const s = buildSet({ status: "applied", ts: "x", skip: undefined });
    expect(s.expr).toBe("SET #a0 = :v0, #a1 = :v1");
    expect(s.names).toEqual({ "#a0": "status", "#a1": "ts" });
  });
  it("refuses non-loopback endpoints", () => {
    expect(() => {
      assertLoopbackEndpoint("https://dynamodb.us-east-1.amazonaws.com");
    }).toThrow();
    expect(() => {
      assertLoopbackEndpoint("http://127.0.0.1:8000");
    }).not.toThrow();
  });
});

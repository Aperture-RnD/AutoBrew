// SPDX-License-Identifier: UNLICENSED
/**
 * Where the dev PKI lives inside `secrets/devca/` (git-ignored). Consumers (compose, the
 * rule-bridge, the sim-gateway, 2D's API server, 2G's flashing tool) use these relative
 * paths, so they are a contract: change them only together with docs/local-dev.md.
 *
 *   mqtt-ca/ca.key, ca.crt            MQTT device PKI root (mirrors AWS IoT's CA role).
 *                                     NEVER install it in an OS/browser trust store.
 *   https-ca/ca.key, ca.crt           Name-constrained root for localhost HTTPS only
 *                                     (localhost, *.localhost, 127.0.0.0/8, ::1). This is
 *                                     the one you may trust locally.
 *   mosquitto/                        Exactly what the broker container mounts (read-only):
 *     ca.crt server.crt server.key    broker TLS identity + client-cert trust anchor
 *     healthcheck.crt healthcheck.key svc.healthcheck identity for the container health check
 *   gateways/<gatewayId>/             one per gateway (CN = gatewayId = IoT Thing name)
 *     client.crt client.key ca.crt    flash these to the ESP32 / give to the sim-gateway
 *   services/<svc.name>/              local service identities (CN = svc.<name>)
 *     client.crt client.key ca.crt
 *   localhost.crt, localhost.key      Vite + local API server TLS (issued by https-ca)
 *   tls-proxy/server.crt, server.key  the cognito-local TLS proxy container's own identity
 *                                     (issued by https-ca; only this dir is mounted into it)
 *   manifest.json                     public summary (fingerprints, expiry); no key material
 */
import { join } from "node:path";

/** Service identities the local stack uses. The ACL file grants each one its own rights. */
export const SERVICE_IDENTITIES = ["svc.rule-bridge", "svc.api", "svc.itest"] as const;
/** Identity the broker health check connects as (lives in mosquitto/, see above). */
export const HEALTHCHECK_IDENTITY = "svc.healthcheck";

/** All paths under one devca root. */
export function devcaLayout(root: string) {
  return {
    root,
    mqttCa: { key: join(root, "mqtt-ca", "ca.key"), crt: join(root, "mqtt-ca", "ca.crt") },
    httpsCa: { key: join(root, "https-ca", "ca.key"), crt: join(root, "https-ca", "ca.crt") },
    mosquitto: {
      dir: join(root, "mosquitto"),
      ca: join(root, "mosquitto", "ca.crt"),
      crt: join(root, "mosquitto", "server.crt"),
      key: join(root, "mosquitto", "server.key"),
      healthCrt: join(root, "mosquitto", "healthcheck.crt"),
      healthKey: join(root, "mosquitto", "healthcheck.key"),
    },
    identity: (id: string) => {
      const dir = join(root, id.startsWith("svc.") ? "services" : "gateways", id);
      return {
        dir,
        crt: join(dir, "client.crt"),
        key: join(dir, "client.key"),
        ca: join(dir, "ca.crt"),
      };
    },
    // Fixed names the web dev server reads by default (web/vite.config.ts;
    // overridable there with AUTOBREW_DEV_TLS_CERT / AUTOBREW_DEV_TLS_KEY).
    https: {
      dir: root,
      crt: join(root, "localhost.crt"),
      key: join(root, "localhost.key"),
    },
    // The TLS proxy in front of cognito-local (docker-compose.yml `tls-proxy`) gets its own
    // key, so that container never holds the key the API and web servers use.
    tlsProxy: {
      dir: join(root, "tls-proxy"),
      crt: join(root, "tls-proxy", "server.crt"),
      key: join(root, "tls-proxy", "server.key"),
    },
    manifest: join(root, "manifest.json"),
  };
}
export type DevcaLayout = ReturnType<typeof devcaLayout>;

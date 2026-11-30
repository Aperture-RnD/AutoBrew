# Local development stack

An offline stand-in for AWS that keeps the security model: mutual TLS and per-gateway
topic ACLs (IoT Core), the IoT Rule → ingest path with a DLQ, the single DynamoDB table,
JWT auth (Cognito), and HTTPS-only browser-facing servers with the same TLS policy and
security headers as CloudFront (ADR-0011). Simulated devices come from `@autobrew/simulator`.

```
@autobrew/simulator ─ sim-gateway (1 mTLS client per gateway) ─┐
ESP32 gateway (LAN, phase 2G) ─────────────────────────────────┼─► Mosquitto :8883 (mTLS, ACL)
                                                               │        │ svc.rule-bridge (read-only)
local API https://localhost:8443 ── svc.api (publishes cmd only) ┘      ▼
                                                               rule-bridge ─► DynamoDB Local :8000
web https://localhost:5173 ─┬─► local API (JWT, CORS = web origin)   └─► DLQ .docker-data/rule-bridge/dlq.jsonl
                            └─► tls-proxy https://localhost:9229 ─► cognito-local (internal network only)
```

## Prerequisites

- Docker Desktop (WSL2 backend), running. Check with `docker info`.
- Node 24, `npm ci` at the repo root.
- OpenSSL 1.1.1 or newer. The dev CA looks for it in this order: `$AUTOBREW_OPENSSL`, then
  `PATH`, then the usual Windows installs (msys2 ucrt64/mingw64, Git for Windows, OpenSSL-Win64).

## Commands

| Command | What it does |
|---|---|
| `npm run local:up` | builds shared + simulator, runs `devca` (idempotent), `docker compose up --wait`, then seeds |
| `npm run local:api` | the local API on https://localhost:8443/v1, mounting the same handlers as the Lambdas (needs `local:up`; commands are acked only while `local:bridge` and `local:sim` run) |
| `npm run local:bridge` | runs the rule-bridge in the foreground (stand-in for the IoT Rule + ingest Lambda) |
| `npm run local:sim -- --scenario <name> [--speed 60] [--duration 2h] [--seed 1]` | plays a simulator scenario in real time from "now", one mTLS client per gateway; answers commands from the API. `--list` shows the scenarios |
| `npm run local:seed` | idempotent seed. Pass `--rotate-claim-codes` to replace lost codes, `--no-history` to skip sample data |
| `npm run local:verify-broker` | checks the broker with real `mosquitto_pub`: a client without a cert is refused, gateway A can't publish to B, a gateway can't publish `cmd`, TLS 1.1 is refused, and 1883 is closed |
| `npm run test:local` | scenario and HTTPS integration tests (needs the stack up; runs its own bridge) |
| `npm run dev:web:local` | the web dev server on https://localhost:5173 against the local stack (see below) |
| `npm run test:e2e:local` | Playwright e2e against the real local stack (see below) |
| `npm run local:status` / `local:down` / `local:reset` | `compose ps`, stop (keeps data), stop and **delete** all local data (keeps the dev PKI) |
| `npm run devca -- [--gateway gw-…] [--lan-ip 192.168.x.y] [--force] [--rotate-ca]` | dev PKI only |

## Services

| Service | Image (pinned by digest in `docker-compose.yml`) | Host port | Notes |
|---|---|---|---|
| mosquitto | `eclipse-mosquitto:2.0.22` | `0.0.0.0:8883` (`AUTOBREW_MQTT_BIND=127.0.0.1` to limit it to loopback) | TLS ≥ 1.2 only, `require_certificate`, `use_identity_as_username`, `use_username_as_clientid`, no 1883, `max_packet_size` = `MAX_WIRE_PAYLOAD_BYTES` |
| dynamodb | `amazon/dynamodb-local:3.3.1` | `127.0.0.1:8000` | `-sharedDb`, named volume; table `AutoBrew` + GSI1 + TTL created by the seed |
| cognito | `jagregory/cognito-local:5.3.0` | none | pool `autobrew-local`, public client (no secret). Reachable only from `tls-proxy` on the internal network `cognito-internal`, which has no route to the host or the Internet |
| tls-proxy | `nginxinc/nginx-unprivileged:1.30.6-alpine` | `127.0.0.1:9229` | HTTPS front end for cognito-local (ADR-0011). `local:up` renders its `nginx.conf` from the shared policy into `.docker-data/tls-proxy/`. Its cert comes from `secrets/devca/tls-proxy/` |

All containers run as non-root users with `no-new-privileges` and `cap_drop: ALL`, and use
named volumes. The broker, cognito and the TLS proxy run read-only. One-shot `*-init` containers fix
volume ownership, holding only `CAP_CHOWN` and no network.

## Dev PKI (`secrets/devca/`, git-ignored)

| Path | Purpose |
|---|---|
| `mqtt-ca/` | Root for the MQTT device PKI (the AWS IoT CA's role). **Never** put it in an OS or browser trust store. |
| `https-ca/ca.crt` | Root for localhost HTTPS, **name-constrained** to `localhost`, `*.localhost`, `127.0.0.0/8` and `::1`. This is the only root you may trust locally (devca prints the commands). |
| `localhost.crt`, `localhost.key` | TLS for Vite and the local API (`web/vite.config.ts` reads these by default) |
| `tls-proxy/` | Server cert and key for the cognito-local TLS proxy (issued by the HTTPS CA), mounted read-only |
| `mosquitto/` | What the broker mounts, read-only: server cert and key (SANs `localhost`, `mosquitto`, `host.docker.internal`, loopback, detected LAN IPs), CA cert, and the health-check identity |
| `gateways/<gatewayId>/` | `client.crt`, `client.key`, `ca.crt`, with CN = gatewayId. Flash these to the ESP32 (2G) or let the sim-gateway use them. |
| `services/svc.{rule-bridge,api,itest}/` | Local service identities |
| `manifest.json` | Public summary: fingerprints and expiry dates |

Keys are P-256, generated and read only by openssl. Leaves are valid for 397 days and are
re-issued automatically when they are missing, expiring, or no longer match their CA, CN,
SANs, or key. If your LAN IP changes, re-run `npm run devca` and restart mosquitto. The
script refuses to write anywhere inside the repo except the git-ignored `secrets/`.

## HTTPS on every local server (ADR-0011)

The web dev/preview server (5173), the local API (8443) and the cognito TLS proxy (9229)
listen **only** on HTTPS. There is no plain-HTTP listener and no fallback. A plain-HTTP
request gets no HTTP response at all. Without the dev certificate, the servers refuse to
start and tell you to run `npm run devca`. DynamoDB Local (8000) stays plain HTTP on
loopback because only Node processes talk to it.

- **One shared definition.** `cloud/infra/lib/http-security.ts` holds the TLS policy (TLS 1.2+
  with the CloudFront `TLSv1.2_2021` suites), the security headers (HSTS, CSP, frame deny,
  nosniff, referrer and permissions policy) and the CSP profiles. CDK builds the CloudFront
  response headers policy from it. `cloud/local/lib/local-https.ts` (local API and Vite) and
  `cloud/local/tls-proxy/render.ts` (nginx) use the same values. The local CSP profile differs
  from production only in its `connect-src` origins, and the Vite dev server also allows
  what hot reload needs. Tests compare every server's headers with the shared definition.
- **Host allow-list.** A request whose `Host` (or HTTP/2 `:authority`) is not `localhost`,
  `127.0.0.1`, `[::1]` or a name in `AUTOBREW_ALLOWED_HOSTS` gets `421` before any routing.
  `AUTOBREW_ALLOWED_HOSTS` is a comma-separated list and accepts only `*.localhost` names.
  This blocks DNS-rebinding attacks from web pages you visit.
- **CORS** on the API and the proxy allows only the local web origin (`AUTOBREW_WEB_ORIGIN`,
  default `https://localhost:5173`). The proxy strips the emulator's own permissive CORS headers.
- **Ports:** `AUTOBREW_API_PORT` (default 8443) and `AUTOBREW_WEB_PORT` (default 5173). The
  proxy port 9229 is fixed because it is part of the token issuer.

### One-time step: trust the dev HTTPS CA

Browsers must trust `secrets/devca/https-ca/ca.crt` before they open https://localhost. The CA
is name-constrained to `localhost`, `*.localhost`, `127.0.0.0/8` and `::1`, so it can't vouch
for any other site. `npm run devca` prints these commands with the full path. Run one of them
yourself, for your user only. **Never** do this with the MQTT CA.

| OS | Trust | Undo |
|---|---|---|
| Windows | `certutil -user -addstore Root secrets\devca\https-ca\ca.crt` | `certutil -user -delstore Root "AutoBrew Local HTTPS CA"` |
| macOS | `security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db secrets/devca/https-ca/ca.crt` | In Keychain Access → login, delete "AutoBrew Local HTTPS CA" |
| Linux | `sudo cp secrets/devca/https-ca/ca.crt /usr/local/share/ca-certificates/autobrew-local-https.crt && sudo update-ca-certificates` | Delete that file, then run `sudo update-ca-certificates --fresh` |
| Firefox (own store) | Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import | Delete it in the same dialog |

Node processes don't use the OS store. The local tools pass the CA explicitly (TLS `ca`
option), or you can set `NODE_EXTRA_CA_CERTS` for a single process. TLS verification is never
disabled. If you rotate the CA (`npm run devca -- --rotate-ca`), trust the new one and remove
the old one.

## Running the web app against the local backend

1. Run `npm run local:up` (containers, dev PKI, seed).
2. In separate terminals, run `npm run local:api`, `npm run local:bridge`, and
   `npm run local:sim -- --scenario normal-ale-fermentation` for live telemetry and command acks.
3. Run `npm run dev:web:local`, then open https://localhost:5173 (after the trust step above).
   `/config.json` is generated from `.docker-data/local-env.json`. It points at the local API
   and at cognito-local through the proxy, uses `USER_PASSWORD_AUTH` (allowed only in
   dev-tools builds, ADR-0008) and sets `features.mfa: false` (ADR-0009).
4. Sign in as `demo@autobrew.localhost`. The password is in `secrets/local-dev/seed.json`.
   Tokens are kept in memory only, so a full page reload signs you out. This is by design.

Run only one `local:bridge` and one `local:sim`: a second process with the same MQTT
identity takes over the first one's session. Start the bridge before the sim, so the broker's
retained gateway status (possibly an old Last Will) is ingested before the sim announces
`online`.

## Local end-to-end tests

`npm run test:e2e:local` (`web/playwright.local.config.ts`, `web/e2e-local/`) runs the
hardened `--mode local-stack` build, served over HTTPS by `vite preview`, against the real
stack with no mocks. The flow is register → confirm → sign in → claim seeded node A (claim
code read at runtime from `seed.json`) → live telemetry and gateway status → `setMode` → the
device-reported mode → sign out → a protected route redirects to sign-in. The suite also
checks the shared headers, the Host allow-list, that plain HTTP gets no response, that TLS
1.0/1.1 are refused, and that the page has no CSP violations.

- **Needs only `npm run local:up`.** Global setup starts `local:api` if nothing listens on
  8443. It starts `local:bridge` and `local:sim` if the demo user's node B is not reporting
  live. It stops only what it started. Run both the bridge and the sim yourself, or neither.
- **Bridge backlog.** The rule-bridge has a persistent MQTT session, so messages published
  while no bridge runs (for example by `npm run test:local`) are delivered when it next
  starts, and the broker drops the excess. A queued Last Will can then mark the gateway
  offline after the sim announced `online`. Global setup waits for fresh telemetry (backlog
  drained) and reconnects the sim if the gateway still shows offline. When you run the
  bridge by hand after `test:local`, restart `local:sim` once the bridge has caught up.
- **No OS trust step needed.** Chromium trusts exactly the public-key (SPKI) hashes of the two
  local leaf certificates, and verification stays on.
- **No secrets in output.** The test user and password are generated at runtime. Traces,
  screenshots and videos are off, so the password and the claim code never land in test output.
- **Seed data is restored.** Node A is borrowed from the demo user and given back with the
  idempotent seed. Claim codes are not rotated.
- **Email confirmation.** cognito-local has no mailer, so the test confirms the account with
  the emulator's `AdminConfirmSignUp`. The simulator e2e suite covers the confirm-code screen.

## Broker ACL (`cloud/local/mosquitto/acl`)

The ACL mirrors the per-gateway IoT policy in `docs/architecture.md` §4 (`%u` = cert CN =
Thing name), and a unit test fails if the two drift apart:

- **Gateways** may write `autobrew/v1/gw/%u/node/+/{telemetry,state,backfill,cmd/ack}` and
  `autobrew/v1/gw/%u/status`. They may read only `autobrew/v1/gw/%u/node/+/cmd`. They can never
  publish `cmd` and never touch another gateway's namespace.
- **`svc.rule-bridge`** and **`svc.itest`** may only read uplinks from every gateway.
- **`svc.api`** may only write `autobrew/v1/gw/+/node/+/cmd`.
- **`svc.healthcheck`** may only read `$SYS/broker/uptime`.

Service CNs contain a `.`, which is outside the device-ID alphabet, so a service identity can never be
mistaken for a gateway.

## Rule-bridge and DLQ

The rule-bridge subscribes as `svc.rule-bridge` with a persistent session and handles one
message at a time. It sends the PUBACK only after the write finishes (at-least-once, like
AWS). Each message goes to the ingest core (`cloud/local/rule-bridge/ingest-core.ts`),
which uses the same checks and order as the simulator's `checkIngest`:

1. size
2. JSON
3. contract uplink topic
4. strict zod schema
5. body IDs equal the topic's IDs
6. `NODE#id/META` binding
7. conditional writes using the shared mapping (`historyItemFromReading`, `latestPatches*`,
   `patchesFromAck`)

Rejected messages cause **no writes** and are appended to
`.docker-data/rule-bridge/dlq.jsonl`, which rotates at 10 MB. Each entry holds the reason,
a short detail, the topic, the IDs, the payload length and SHA-256, and a ≤ 512-byte preview
passed through the secret redactor.

DLQ reasons are `oversize`, `not_json`, `bad_topic`, `schema`, `id_mismatch`, `unknown_node`,
`wrong_gateway`, `unknown_command`, `ack_conflict`, and `store_error` (after 3 retries).

## Seeded data

| What | Where it comes from or goes |
|---|---|
| Nodes | `n-51a…01`, `…02` and `…03` are bound to `gw-51a000000001`. `gw-51a0000000ff` has no nodes. Same IDs as the simulator's `FLEET_IDS` (`cloud/local/dev-fleet.json`; override with `AUTOBREW_FLEET`). |
| Demo user | `demo@autobrew.localhost` owns nodes A and B. Node C is unclaimed (claim and pairing flows). |
| Sample history | The last 24 h of the `normal-ale-fermentation` scenario, passed through the real ingest path |
| Demo password and claim codes | Random. Written **only** to `secrets/local-dev/seed.json`, never printed. |
| Pool ID, client ID, issuer, JWKS URI, endpoints | `.docker-data/local-env.json`, not secret, for 2D and 2E |

## Known deviations from AWS

- **cognito-local supports only `USER_PASSWORD_AUTH`, not SRP.** Its token-signing key is
  public (bundled with the package), so any token it signs is forgeable. That is fine on
  loopback, but never expose port 9229 or reuse its JWKS outside local dev. The app client
  allows SRP and password auth so one web code path can pick the flow by environment. In
  AWS, only SRP and refresh are enabled. MFA is off locally because cognito-local supports
  SMS MFA only.
- The issuer is `https://localhost:9229/<poolId>` (through the TLS proxy), and the JWKS is
  served at `https://localhost:9229/<poolId>/.well-known/jwks.json`. The local API uses a
  generic RSA JWT verifier pinned to that issuer, because `CognitoJwtVerifier` expects AWS
  issuer URLs. Deployed Lambdas refuse this configuration (ADR-0008).
- cognito-local has no mailer. It writes confirmation codes to its own log.
- DynamoDB Local has no KMS and no PITR, and it accepts TTL settings but never expires items.
- Gateway presence is stored per ADR-0010. `status` messages and the broker-published Last
  Will update `GW#<id>/STATUS` and add `GW#<id>/EV#<ts>` events (TTL 90 days). Node detail
  shows the gateway summary to the node's owner. In AWS, the source of truth is the IoT
  lifecycle events (`$aws/events/presence/...`), which Mosquitto doesn't have. A Last Will has
  no `ts`, so it is stamped with its receive time. If a bridge starts after the gateway
  announced `online`, a retained Last Will replayed to it can mark the gateway offline, so
  start the bridge first.
- A payload larger than `max_packet_size` makes Mosquitto drop the connection, which then
  publishes the gateway's Last Will. IoT Core instead rejects the single message.

## Troubleshooting

- **The browser shows a certificate error**: do the one-time trust step above. If it still
  fails, `npm run devca` may have re-issued the leaf certificate, so restart Vite and the
  local API.
- **`421 Misdirected Request`**: the Host isn't allowed. Use `localhost`, or add your
  `*.localhost` name to `AUTOBREW_ALLOWED_HOSTS`.
- **`port is already allocated`** (another checkout or worktree runs the stack): stop it there
  with `npm run local:down`. Or run every `local:*` command with the same
  `COMPOSE_PROJECT_NAME` (for example `autobrew-wt`) so that checkout uses its own volumes.
  The host ports are the same either way, so only one stack can run at a time.

- **`Docker daemon not reachable`**: start Docker Desktop and wait until `docker info` works.
- **A container is unhealthy**: run `docker compose logs <service>`. If mosquitto fails
  because certs are missing, run `npm run devca`.
- **The ESP32 can't connect**: the broker cert must include the IP the board dials. Run
  `npm run devca -- --lan-ip <ip>`, then `docker compose restart mosquitto`. Also allow
  TCP 8883 in the Windows firewall.
- **The seed warns that a node is owned by another user**: the cognito and DynamoDB
  volumes are out of sync. Run `npm run local:reset`, then `npm run local:up`.
- **You lost `secrets/local-dev/seed.json`**: run `npm run local:seed -- --rotate-claim-codes`.
  The demo password is reset automatically.
- **Messages vanish**: check `.docker-data/rule-bridge/dlq.jsonl` and the broker log. ACL
  denials show up only as a not-authorized PUBACK to the publisher (MQTT 5) and never reach the bridge.
- **Git Bash mangles container paths** such as `/mosquitto/...`: prefix the command with
  `MSYS_NO_PATHCONV=1`, or use `npm run local:verify-broker`.

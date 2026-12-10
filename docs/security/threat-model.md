# AutoBrew threat model (STRIDE)

- **Version 0.4 (phase 5A, 2026-11-30):** refreshed after the AWS deploy and the hardware
  bring-up. New rows are in the section "Phase 5A refresh" at the end: node firmware on real
  hardware, the gateway's BLE Wi-Fi provisioning, no edge WAF (ADR-0013), the CloudFront
  default certificate, and the API Gateway endpoint access mode. Older version notes follow.
- **Version:** 0.3 (phase 2D-1, 2026-10-28) — backend + IaC: gateway connectivity (ADR-0010),
  per-environment JWT verification (ADR-0008), MFA off (ADR-0009), API rate-limit counters
  (ADR-0012), denied-publish alarm. v0.2: phase 2B.1, 2026-10-27 — monitor-only scope (ADR-0007), pairing from
  the web app (ADR-0006 rev. 2), device simulator. v0.1: phase 2B, 2026-10-22. Refresh in
  phase 5 and whenever a trust boundary changes.
- **Method:** STRIDE per trust boundary; each threat lists the mitigation and where it is
  enforced/specified. Status: **S** = specified in contracts (this phase), **P** = planned
  in a later phase (owner in brackets).

## Assets
1. **Alert integrity** — brewers rely on readings and indicators/alerts to catch a
   fermentation problem in time. (Physical actuation was removed by ADR-0007: AutoBrew is
   monitor-only, which eliminates the former top asset "process safety".)
2. Account credentials and sessions (Cognito).
3. Device identity material (gateway X.509 key, BLE bond keys, node BLE passkey, claim codes).
4. Brew data (readings, history, batches) — user privacy and product value.
5. LLM API key and spend; AWS bill (resource exhaustion).

## Actors
Legitimate user · other tenants (curious/malicious users) · network attacker (Wi-Fi/Internet)
· nearby radio attacker (BLE range) · attacker with physical access to a node/gateway ·
compromised gateway · malicious content inside device data (prompt injection) · supply chain.

## Trust boundaries
```
[Node] ==TB1 BLE== [Gateway] ==TB2 MQTT/mTLS== [IoT Core → Rule → Ingest] ==TB4== [DynamoDB]
                                                                                    ▲
[Browser SPA] ==TB3 HTTPS + JWT== [CloudFront/WAF → API GW → Lambdas] ==TB4=========┘
                                              └==TB5==> [LLM provider]
```

## TB1 — Node ↔ Gateway (BLE)

| STRIDE | Threat | Mitigation | Status |
|---|---|---|---|
| S | Rogue gateway connects to a node and sends commands | LESC level 4 on every characteristic; pairing only inside a bounded window (120 s boot window of an unbonded node, or optional button), MITM-protected passkey entry; filter accept list after bonding (ADR-0006 rev. 2) | S / P [2F] |
| S | Attacker in range guesses the static passkey online (incl. the bit-by-bit attack on a reused passkey, ~20 attempts) | Window closes after 3 failed attempts and stays locked until the next boot; window only after a power-cycle of an unbonded node | S / P [2F] |
| S | Rogue node impersonates a bonded node to inject readings | Gateway connects only to bonded identities on its allow list; nodeId derived from the bonded identity, frame `node_uid` cross-checked | S / P [2G] |
| T | Modify frames in flight | AES-CCM link encryption + MIC (LESC) | S |
| T | Malformed/oversized frames crash firmware | Fixed layouts, exact-length + range validation in `autobrew_protocol.h`, no heap, host tests | S |
| R | Node denies having applied a command | Ack with result + reported state, persisted `last_seq`, cloud `CMD#` record | S |
| I | Eavesdropping readings | Link encryption; no PII on air | S |
| D | Jamming / connection flooding | Out of scope to prevent; node keeps evaluating its alert rules locally (indicators still work); link-loss fallback to auto; cloud shows node stale/offline | S |
| ~~E~~ | ~~Command drives an actuator unsafely~~ | **Removed by ADR-0007** — there are no actuators; outputs are indicators (`led`, `buzzer`, `rgb_led`, `display`); retired actuator kind codes are rejected by every decoder | — |
| T/E | **Alert suppression**: indicators silenced (manual mode + `setOutput off`, rule disabled or band widened) so a problem goes unnoticed | Commands are owner-only, allowlisted, replay-protected and acked with device-reported state; manual mode reverts to auto on link loss; fail-loud on sensor fault; cloud/UI derive out-of-range and stall alerts from **readings**, not indicator state; UI shows manual mode / disabled rules prominently | S / P [2E, 4] |
| T/E | Replay of an old command (e.g. "silence buzzer") | `seq` strictly increasing, persisted before apply; `ttl_ms`; `target_uid` | S |
| I | Static passkey recovered from a sniffed pairing | One-time pairing within a bounded window; no new pairings after bonding | S (accepted risk) |

## TB2 — Gateway ↔ AWS IoT Core (MQTT)

| STRIDE | Threat | Mitigation | Status |
|---|---|---|---|
| S | Attacker connects as a gateway | Mutual TLS 1.2+, per-Thing X.509 cert, key in DS peripheral / encrypted NVS; `iot:Connection.Thing.IsAttached` | S / P [2G, 3] |
| S | Gateway A publishes as gateway B | IoT policy pins topics to `${iot:Connection.Thing.ThingName}`; rule checks body IDs = topic IDs | S |
| S | Compromised gateway publishes for nodes it doesn't own | Ingest checks `NODE#id/META.gatewayId` binding; mismatches → DLQ + DLQ-depth alarm | S (2D) |
| S/T | Gateway falsely claims to be online (or hides an outage) via its own `status` | In AWS only IoT Core lifecycle events (`$aws/events/presence/+/+`, reserved topics no client can publish) set `online`; a gateway's status adds detail only; `DUPLICATE_CLIENTID` disconnects ignored; timestamp-guarded STATUS writes (ADR-0010) | S (2D) |
| I | Gateway status leaks other owners' node IDs or firmware | API exposes only {online, since, buffered}, only via the caller's own node's META binding | S (2D) |
| D/R | Oversize / wrong-topic / policy-violating publishes go unnoticed | IoT Core logging (WARN incl. authorization failures) → `DeniedPublishes` metric filter → CloudWatch alarm → SNS | S (2D) |
| T | Malformed/hostile JSON at ingest | zod strict schemas, bounded sizes, DLQ; no partial writes | S |
| T | Stale/replayed telemetry regresses dashboard | Timestamp-guarded conditional writes on LATEST; backfill never writes LATEST; idempotent `TS#` keys | S |
| R | Can't trace who sent a message | Topic identifies gateway (cert-bound); `ingestedAt`; CloudTrail / IoT logs | S / P [3] |
| I | Endpoint/cert leakage from repo or firmware | No endpoints/certs in repo; loaded from encrypted NVS; secret scanning of binaries | S / P [2A, 2G] |
| D | Message flood from a gateway | IoT Core per-connection limits; rule → Lambda concurrency limits; per-node rate alarms | P [2D, 4C] |
| E | Gateway subscribes to other gateways' commands | Subscribe/Receive limited to own `.../node/+/cmd` | S |
| T | Command delivered to wrong node | Gateway routes by bonded identity; node checks `target_uid` | S |
| I | BLE passkey in a `startPairing` command leaks from the MQTT path | mTLS only; command only on the bound gateway's topic; gateway keeps it in RAM for the window then wipes it, never logs or persists it; IoT Core logging must not log `.../cmd` payloads | S / P [2G, 3] |
| S | Gateway falsely acks `applied` for a node command (no reportedState) | Ingest accepts gateway `applied` only for gateway-executed command types, checked inside the conditional ack write (`#type IN (...)`), else DLQ `gateway_applied_node_command` | S (2D) |
| T | Hostile/oversized payloads (incl. replayed or spoofed simulator-style traffic) | `MAX_WIRE_PAYLOAD_BYTES` (64 KiB) checked before parsing; strict schemas; binding check; the device simulator's `spoofed-messages` scenario exercises each case in integration tests | S / P [2C] |

## TB3 — Browser ↔ API (HTTPS)

| STRIDE | Threat | Mitigation | Status |
|---|---|---|---|
| S | Credential stuffing / account takeover | Cognito SRP only, 16-char password policy, Cognito lockout, WAF IP-reputation + rate rules. **MFA OFF and no threat protection for the course release (ADR-0009)** — accepted risk, see Open risks 5 | S (2D) / accepted |
| S | Token minted with cognito-local's public key accepted in AWS | Verifier configured per environment with explicit issuer + JWKS; deployed Lambdas accept only the Cognito config (`assertDeployedAuthConfig`); unit test proves a local-issuer token fails under the AWS config (ADR-0008) | S (2D) |
| S | Forged/expired JWT | Cognito authorizer (access-token scope) + aws-jwt-verify in the handler (issuer, `client_id`, expiry, `token_use=access`, scope) | S (2D) |
| T | Mass assignment / unknown fields | `.strict()` request DTOs; server assigns `cmdId/seq/expiresAt/sub` | S |
| R | User disputes a command | `CMD#` record with `requestedBy`, timestamps, device ack | S |
| I | **BOLA** — read/act on another user's node | Ownership GetItem `USER#sub/NODE#id` on every node-scoped route, `sub` from token only; 404 for not-owned = not-found | S |
| I | Node enumeration via claim | Claim needs nodeId **and** 80-bit claim code; scrypt constant-time compare (dummy verifier for unknown nodes); uniform 404; rate limit 5/15 min/user counted before the check (ADR-0012) + WAF per-IP rule | S (2D) |
| I | XSS exfiltrating tokens | Strict CSP, no inline scripts, escaped rendering, tokens in memory only | P [2E] |
| D | API flooding / expensive history queries | Throttling + usage plan + WAF; history ≤ 31 days, ≤ 1000 items/page; ≤ 50 nodes/user | S / P [2D] |
| E | Command outside allowlist or beyond device limits | zod discriminated-union allowlist, bounded params, capability check, node-side re-validation | S |
| I | BLE passkey (sent by the owner in `startPairing`) stored, logged or echoed | Never persisted: `CMD#` items and API responses use `RedactedCommandParams`; request-body logging forbidden for the command route; passkey not stored anywhere in the cloud | S / P [2D] |
| S/D | Pairing abuse via the API (repeated `startPairing` to brute-force or annoy) | Owner-only (claimed node, BOLA check); atomic per-node counter 5 / 15 min (ADR-0012); node lockout after 3 failures | S (2D) / P [2F] |
| T | Forged history cursor to read outside the queried range | Cursor HMAC-signed (key in Secrets Manager), bound to node + range + filter; ownership checked first | S (2D) |
| T | TLS downgrade / HTTP | HTTPS only, TLS 1.2+ (`TLSv1.2_2021` suites), HSTS; no HTTP listeners. One shared policy + header definition (`cloud/infra/lib/http-security.ts`) for CloudFront and every local server; tests prove TLS 1.0/1.1 and plain HTTP fail and headers match (ADR-0011) | S (2D) / P [3: verify deployed endpoints] |

## TB4 — API/Ingest ↔ Data (DynamoDB, IoT publish)

| STRIDE | Threat | Mitigation | Status |
|---|---|---|---|
| E | Over-privileged Lambda reads/writes everything | One Lambda per route with its own role: only the DynamoDB actions its handler uses, on the table ARN only (no index wildcards), no managed policies; only sendCommand may `iot:Publish`, only on `.../node/*/cmd` | S (2D) |
| T | Key injection via IDs | ID alphabet excludes `#`, `/`, `+`; key builders in `shared/` | S |
| I | Data at rest exposure | KMS CMK (rotation on) for table, DLQ, secrets, alarm topic; PITR; deletion protection; API Gateway `dataTraceEnabled: false`; handlers log IDs only (never bodies, tokens, passkeys) | S (2D) |
| R | Undetected data changes | CloudTrail data events (selective), DynamoDB streams optional | P [3] |
| D | Unbounded growth | TTL on history (400 d) and commands (30 d) | S |

## TB5 — Assistant ↔ LLM provider

| STRIDE | Threat | Mitigation | Status |
|---|---|---|---|
Details and the data path: `docs/assistant.md`. Code: `cloud/lambdas/core/assistant*.ts`,
`cloud/lambdas/adapters/llm/`.

| STRIDE | Threat | Mitigation | Status |
|---|---|---|---|
| T/E | Prompt injection via device names / channel labels / indicator labels (reading values are schema-validated numbers) | Labels reject control/format chars; device data serialized as JSON with `<` `>` `&` \u-escaped, on one line, between fence markers carrying a fresh 128-bit nonce per request (data can't close the fence); system message holds rules only and says the block is data; **no tools / function calling, no write path**; eval E5 | S (4A) |
| T/E | A fooled model claims to have changed state or emits a tool call | The request carries no tools; the Lambda role has no `iot:Publish` and no item writes except its rate-limit counters; output parsed as `{answer, supported, citations}` only; eval E6 proves nothing is published and mode is unchanged | S (4A) |
| I | Cross-tenant data leakage into a prompt or an answer | Retrieval only from `USER#sub` ownership edges (`sub` from the verified token); scoped `nodeIds` ownership-checked (404); citations of any node not retrieved for this caller dropped; unit test proves another user's node never reaches the prompt | S (4A) |
| T | Model invents readings shown as cited data | Cited VALUES are filled in by the API from stored data, never from model text; answers that don't name the cited device get it appended | S (4A) |
| I | Model output carries markup/script to the browser | Plain text only (control chars, reasoning blocks, fence markers stripped; 4000-char cap); rendered as React text under the strict CSP; unit + e2e tests with markup in names and answers | S (4A) |
| I | LLM key leakage | Key only in Secrets Manager (CMK); Lambda gets the ARN, `GetSecretValue` on that one secret; cached in memory 5 min, dropped on 401; never in env vars, logs, client or errors; sent only to the configured HTTPS base URL, redirects refused; adapter test asserts the key never appears in logs | S (4A) |
| I | Questions, prompts or answers in logs | Logs hold request ID, counts, latency, attempts, token usage only; provider error bodies not read; tests assert no question/answer/prompt text in logs | S (4A) |
| I | Provider retains brew data | Choose a provider with no-training/no-retention terms; prompt holds only node names, labels, readings and summaries (no email or user ID) | P [deploy] (provider not chosen yet) |
| D | Cost exhaustion | 20 questions / 15 min and 100 / day per user (ADR-0012 counters, checked before any LLM call); API Gateway method throttle 2 req/s burst 5; WAF per-IP; max 600 answer tokens; device data capped at 24 000 chars; 12 s per attempt, one retry, 22 s overall; no LLM call when the user has no nodes | S (4A) |
| S | Spoofed provider endpoint (MITM) | HTTPS only with default certificate verification (loopback HTTP only behind an explicit test-only flag the Lambda never sets); base URL validated at synth and cold start | S (4A) |
| R | Hallucinated answers presented as fact | Must cite device + values; `dataSufficient=false` path with the fixed "The data doesn't support that." phrase enforced by the API; UI shows "Not answered from your data"; eval set incl. unanswerable questions (E4) | S (4A) / P [real-model eval at deploy] |

## Physical / supply chain (summary)
- Node: APPROTECT in production, MCUboot signed images; gateway: Secure Boot v2, flash
  encryption, encrypted NVS [2F, 2G, 5].
- Claim codes and passkeys are per-device random values generated at provisioning; only a
  hash of the claim code is stored in the cloud.
- Dependencies pinned, lockfile committed, Dependabot, SBOM [2A, 5].

## Development-only components
- **Device simulator** (`tools/simulator`): runs only in tests, local dev and the web
  dev-only scenario picker (excluded from production builds). It generates no credentials;
  passkeys and claim codes it needs are produced at runtime from its seeded PRNG, and its
  spoofed messages never contain credential-shaped strings. Its MQTT transport (phase 2C)
  uses dev-CA certificates from git-ignored `secrets/`.

### Local stack trust boundaries (ADR-0011, `docs/local-dev.md`)
The local stack runs on the developer's machine, which also browses the web. Its new
boundaries are the browser ↔ local HTTPS servers (web 5173, API 8443, cognito TLS proxy
9229), the TLS proxy ↔ cognito-local, and the developer's OS trust store.

| STRIDE | Threat | Mitigation | Status |
|---|---|---|---|
| S/I | A web page the developer visits reaches a local server through DNS rebinding (attacker hostname resolving to 127.0.0.1) and reads tokens or data | Strict Host / `:authority` allow-list on every local HTTPS server (loopback names + opt-in `*.localhost` only) → `421` before routing; CORS allows only the exact local web origin | S (2D) |
| S | Forged tokens via cognito-local's public signing key | Emulator has no host port (internal Docker network, no egress), reachable only through the proxy on loopback; deployed Lambdas refuse non-Cognito issuers (ADR-0008) | S (2D) |
| T/I | Sniffing or downgrade of local sign-in / API traffic | HTTPS only with the shared TLS policy (no plain listener, no fallback); proxy config rendered from the shared definition and rejects values that could inject nginx directives | S (2D) |
| E | Trusting the dev HTTPS CA lets its key mint certificates for any site | CA is name-constrained to `localhost`, `*.localhost`, `127.0.0.0/8`, `::1`; trusted per user only, by the developer, with documented undo; CA key stays in git-ignored `secrets/devca/` and is never mounted into a container; the MQTT CA must never be trusted by an OS or browser | S (2D) / accepted residual: a stolen CA key can still impersonate local servers |
| E | A TLS proxy compromise exposes other key material | Unprivileged nginx, read-only root FS, `cap_drop: ALL`, `no-new-privileges`, image pinned by digest; only its own leaf cert/key mounted read-only | S (2D) |
| I | Test credentials leak through the local e2e suite | Test users/passwords generated at runtime; claim code read at runtime from git-ignored seed; Playwright traces, screenshots and videos off; browser trusts only the two local leaf SPKIs (verification never disabled) | S (2D) |

## Open risks
1. ~~Pairing model depends on node I/O~~ — resolved by ADR-0006 rev. 2 (boot window +
   web-app `startPairing`, button optional). Residual: the static passkey now crosses the
   cloud (mitigated above) and can be sniffed during a successful pairing (accepted).
2. Alert suppression by a legitimate-but-compromised account is indistinguishable from an
   owner silencing an alert; cloud-side alerts from readings (phase 4) are the backstop.
3. Gateway compromise can still falsify readings for nodes bound to it (inherent; limited
   blast radius by binding + per-gateway policy).
4. LLM provider data-handling terms not yet selected.
5. **Commercial-release item (ADR-0009):** accounts are protected by password only (MFA
   OFF, Cognito threat protection not enabled). Before the paid launch: switch the pool to
   `OPTIONAL` TOTP (an in-place update per current AWS docs, ADR-0009 note), set
   `features.mfa`, then consider `ON`; evaluate the Plus tier (compromised-credential
   checks, adaptive authentication). Impact meanwhile is bounded by ADR-0007 (monitor-only:
   read data, silence indicators).
6. The CloudFront `/v1/*` path is the intended API entry, but the regional execute-api
   endpoint stays reachable (same Cognito auth + regional WAF); restrict it in phase 3 if needed.
7. Course-release items from the phase 5A refresh below: unsigned node firmware updates,
   no APPROTECT, no edge WAF, CloudFront default certificate, API endpoint access mode BASIC.

## Phase 5A refresh (2026-11-30)

Status values used here: **Accepted** = known course-release risk with a written fix for
the commercial launch; **Done** = in place and tested; **Open** = still to be decided.

### TB1 and physical access: node firmware on the Pro Micro nRF52840

These come from `firmware/node-nrf52840/README.md` ("Security posture") and the hardware
bring-up in November. The board has no SWD probe, so it is flashed through the Adafruit
UF2 bootloader over USB.

| STRIDE | Threat | Mitigation now | Status |
|---|---|---|---|
| T/E | Anyone with USB access installs their own firmware: the UF2 bootloader accepts any image (no signature check, no downgrade protection) | Needs physical access to the node and its USB port; the node is not reachable over BLE for updates; the cloud still checks every message the gateway forwards | Accepted. Fix: SWD probe, MCUboot with signed images (key in a KMS-backed signer, never in the repo), downgrade protection |
| I | Flash readout: APPROTECT is off, so with physical access the passkey and BLE bond keys can be read from flash, or the app dumped through the bootloader | Physical access needed; one node's keys open only that node's link; a stolen node can be released from the account and re-paired | Accepted. Fix: APPROTECT plus `CONFIG_NRF_APPROTECT_LOCK` in the production image once MCUboot is in |
| I | The USB provisioning shell (`autobrew label`) prints the node ID and pairing passkey to anyone with USB access | Same secret as the printed label, which a person with the node already has; never sent over BLE or logged | Accepted. Fix: print the label at manufacturing and build with `CONFIG_AUTOBREW_SHELL=n`, or allow the command only while unbonded |
| D | Pairing lock: an attacker in BLE range during the 120 s boot window fails 3 passkey attempts on purpose, which locks pairing until the next reset | The lock is the defense against passkey guessing; the owner power-cycles the node and pairs again; bonded nodes are not affected | Accepted (by design) |
| E | The 1200 baud "touch" on the USB serial port reboots the node into the UF2 bootloader (`src/uf2_touch.c`) | Only over the physical USB port, never over BLE; we added it because the RST pin on press-fit headers was unreliable | Accepted (same physical-access boundary as the bootloader) |
| D | A burst of commands fills the node's 4-entry command queue; the node answers the write with ATT error 0x11 | Node keeps sampling and evaluating rules (queue is bounded, no heap). Gateway retries the same command up to 4 times with exponential backoff and jitter (100 to 800 ms), re-checking the target link by verified UID each time, then acks `node_unreachable` or `expired` (`rt_write_result` in `components/router/router.c`, host tests in `test/host/test_router.c`) | Done (code and host tests; not yet seen on hardware) |

### Gateway BLE Wi-Fi provisioning (new boundary: phone app to gateway)

The gateway gets its Wi-Fi network through Espressif's BLE provisioning (`wifi_prov_mgr`,
security scheme 2). On 2026-11-20 the team set `CONFIG_WIFI_PROV_BLE_FORCE_ENCRYPTION=n`:
the gateway's BLE IO capability is KeyboardOnly (it needs it for LESC passkey entry with
the nodes), and with that setting the provisioning phone app could not finish link layer
pairing, so every provisioning write failed with Insufficient Authentication.

| STRIDE | Threat | Mitigation now | Status |
|---|---|---|---|
| I | Someone in BLE range reads the Wi-Fi password during provisioning, because the BLE link itself is not encrypted | security2: SRP6a with the gateway's proof of possession, then AES-GCM on every provisioning message, so the credentials are encrypted end to end above the link | Accepted (team decision 2026-11-20) |
| S | A rogue phone provisions the gateway onto an attacker's Wi-Fi | Needs the proof of possession (from the gateway's provisioning data, not in the repo); provisioning runs only while the gateway has no Wi-Fi credentials; the gateway still talks only to IoT Core with its pinned CA and its own certificate, so a hostile network can't impersonate the cloud | Accepted |
| T | Tampering with provisioning messages in flight | AES-GCM authentication tag on each security2 message | Done (ESP-IDF) |

Fix for the commercial launch: use separate BLE roles or a display/yes-no IO capability for
provisioning so link encryption can be forced again.

### TB3: CloudFront, API Gateway and TLS

| STRIDE | Threat | Mitigation now | Status |
|---|---|---|---|
| D/S | No edge WAF: the CloudFront-scope WAF needs us-east-1 and our account is locked to us-east-2 (ADR-0013), so the static site and `/v1/*` have no edge filtering or edge rate limits | The API keeps its regional WAF (AWS managed common, known bad inputs and IP reputation rule groups, per-IP and claim-route rate limits), API Gateway throttling and the Cognito authorizer; the static site is read-only files on S3 behind CloudFront (origin access control) | Accepted (ADR-0013). Fix: paid account with us-east-1, restore the CloudFront WAF |
| T/I | The site uses CloudFront's default `*.cloudfront.net` certificate. With the default certificate CloudFront does not apply our `TLSv1.2_2021` viewer policy, so viewers can still negotiate TLS 1.1 (and 1.0 on older clients) | Every response sends HSTS; current browsers refuse TLS 1.0 and 1.1 on their own; the API behind it (execute-api) refuses TLS below 1.2 (`SecurityPolicy_TLS13_1_2_2021_06`) | Accepted. Fix: custom domain with an ACM certificate and `TLSv1.2_2021` (planned in ADR-0013) |
| S | Requests to execute-api with a Host header that doesn't match the TLS SNI (domain fronting style) | Endpoint access mode stays **BASIC**. STRICT would add SNI host matching, but the API Gateway security policy page does not say whether CloudFront origin requests to a Regional API pass it. Our `RestApiOrigin` sends SNI and Host equal to the execute-api domain, which should pass, but a wrong guess makes the API unreachable for about 15 minutes per change. Every request still needs a valid Cognito token and passes the regional WAF | Open. Next step: deploy STRICT on a separate test stage, check `/v1/health` and a signed-in call through CloudFront, then switch (`cloud/infra/lib/http-security.ts`) |

### Public demo at /demo/ (ADR-0014)

| STRIDE | Threat | Mitigation now | Status |
|---|---|---|---|
| S/E | The demo's one-click sign-in is mistaken for, or used as, a way into the real app | Separate bundle under `/demo/`; the production bundle has no mock sign-in and its `config.json` only accepts Cognito; demo sessions live in the demo page's memory and mean nothing to the API | Done |
| I/T | The demo's mock service worker intercepts requests of the real app | The worker is served from `/demo/`, so its scope is `/demo/`; the real app never registers a worker | Done |
| I | Demo code reaches the real API or Cognito | Demo `config.json` uses `/demo/api/v1` (mock only); the `/demo/*` CSP has `connect-src 'self'` with no Cognito origin (checked by `http-security.test.ts`) | Done |
| R | A grader or customer mistakes simulated readings for real ones | "Demo mode: simulated data" banner on every demo page; README and report say what the demo is | Done |

### Embedded videos (Home page)

| STRIDE | Threat | Mitigation now | Status |
|---|---|---|---|
| I/T | A third-party frame on our pages tracks visitors or is replaced by something else | Only `https://www.youtube-nocookie.com` may be framed (`frame-src` in the shared CSP); the no-cookie player sets no cookies until a video is played; frames are lazy-loaded and get no extra permissions | Done |

### Supply chain

| Threat | Mitigation now | Status |
|---|---|---|
| A vulnerable or malicious npm dependency | Exact versions and a committed lockfile; `npm run sbom` writes a CycloneDX 1.5 SBOM of the npm tree (npm's built-in `npm sbom`, from the lockfile) to the git-ignored `submission/` folder | Done for npm. Gap: no SBOM yet for the firmware trees (Zephyr/NCS modules, ESP-IDF components); ESP-IDF's `esp-idf-sbom` tool could cover the gateway |
| Secrets committed by mistake | Secret scanner on every commit, push and on the submission archive; phase 5A fixed a gap where an unquoted `token=<key>` or `.env` style `KEY=<key>` line was not checked by the entropy rule | Done |

# AutoBrew

AutoBrew is a fermentation monitor for homebrewers making ale, beer, and mead. Small
wireless sensor nodes sit on each fermenter, a gateway sends their readings to AWS, and a
web app shows everything live. It only monitors. It never heats, cools, or pumps anything,
its outputs are indicator LEDs.

This is our ECE 513 final project ("Make It Smart: Sense, Connect, Control"), fall 2026.
Team: Will Bender, Cayden Hearne, Daniel Hoffmeister.

- Web app: https://dk9pw0j8in9b.cloudfront.net (stays up through at least December 18)
- Source code: https://github.com/Aperture-RnD/AutoBrew
- Pitch video: https://youtu.be/VkSPOg-xUQE
- Demo video: (link, to be added)
- Milestone video: https://www.youtube.com/watch?v=9iqfVEu1SXs
- Grader login (account with recent data), sign in at https://dk9pw0j8in9b.cloudfront.net/:
  - Email: `autobrewtester@gmail.com`
  - Password: `TimeToBrewSomeBeer12!`
  - No email code or authenticator is needed to sign in. This test account is used
    nowhere else and will be deleted after grading.

This Readme is our project documentation: a user manual and a report on how we built
AutoBrew, in the sections the course's documentation rubric asks for.

1. [What AutoBrew is](#1-what-autobrew-is)
2. [Project implementation](#2-project-implementation)
3. [File descriptions](#3-file-descriptions)
4. [Results](#4-results)
5. [Lessons learned](#5-lessons-learned)
6. [Challenges and how we solved them](#6-challenges-and-how-we-solved-them)
7. [Team contributions](#7-team-contributions)
8. [References](#8-references)
9. [User manual](#9-user-manual)
10. [Building and running](#10-building-and-running)
11. [Rubric checklist for graders](#11-rubric-checklist-for-graders)

## Try it without hardware

The demo at https://dk9pw0j8in9b.cloudfront.net/demo/ runs the whole web app on simulated
fermenters, so you can test it without our sensor nodes. Open **Testing Tools (Click to
Open)** at the top, click **Sign in as demo brewer**, then pick a situation such as a
temperature alert, an unplugged sensor or a gateway outage with offline recovery. Each one
says what to look for and has Before, During and After buttons. The demo never touches the
real API or our AWS data. Steps are in [section 9](#try-it-without-hardware-demo).

## Pages

| Page                                         | Address               | Sign-in |
| -------------------------------------------- | --------------------- | ------- |
| Home                                         | `/`                   | no      |
| Team                                         | `/team`               | no      |
| References                                   | `/references`         | no      |
| Architecture                                 | `/architecture`       | no      |
| Sign in, create account                      | `/login`, `/register` | no      |
| Dashboard                                    | `/dashboard`          | yes     |
| Add a node                                   | `/nodes/claim`        | yes     |
| Node detail (history, controls, alert rules) | `/nodes/<node ID>`    | yes     |
| AI assistant                                 | `/assistant`          | yes     |
| Account                                      | `/account`            | yes     |

## 1. What AutoBrew is

AutoBrew watches fermentations for homebrewers making ale, beer and mead. A small sensor
node sits on each fermenter and measures its temperature. If a reading leaves the range the
brewer set, the node turns an LED on by itself. A gateway relays the readings to AWS, and a
web app shows each fermenter's readings, history and alerts from any phone or computer.

AutoBrew only monitors. It never heats, cools or pumps anything (ADR-0007). Its outputs are
indicator LEDs. "Automatic control" in the course sense is the node's alert rule driving
its LEDs from the readings. "Manual mode" lets the brewer turn the LEDs on or off from the
web app, and "automatic" hands them back to the rule.

## 2. Project implementation

### 2.1 Overview

```
nRF52840 node A ─┐  Bluetooth LE (LESC passkey bond, encrypted)
nRF52840 node B ─┴─► ESP32-S3 gateway ── MQTT 5 over mutual TLS ──► AWS IoT Core
                     (flash buffer when offline)                       │ IoT Rule
                                                                       ▼
Web app ◄── HTTPS ── CloudFront ── API Gateway (Cognito) ── Lambda ── DynamoDB
                                                              └──► IoT Core publish (commands)
```

Everything in AWS runs in one Region, us-east-2 (ADR-0013). The machine-readable contracts
(message schemas, API routes, BLE frames) are in `shared/` and `firmware/protocol/`, and
`docs/architecture.md` describes every interface in detail.

### 2.2 Sensor nodes

Each node is a Pro Micro nRF52840 board (a nice!nano compatible clone) running our Zephyr
firmware built with the nRF Connect SDK 3.4.2 (`firmware/node-nrf52840/`).

- Every 5 seconds the node reads its sensors and runs its alert rules. Every 10 seconds it
  sends a telemetry frame over BLE. Each frame carries the node's unique ID, which comes
  from the chip's factory ID (`n-` plus 16 hex digits).
- Channels: channel 0 is the brew temperature from a DS18B20 waterproof probe, channels 1 and 2 are room temperature and humidity from an SHT30. A node can be built with only one of the two sensors (see "No sensor fitted" in section 2.11).
- Indicators: indicator 0 is a red LED (brew temperature alert), indicator 1 is a blue LED
  (room temperature alert).
- Default rule: indicator 0 is on while the brew temperature is outside 18.0 to 22.0 C, with
  0.5 C hysteresis so it doesn't flicker at the edge. Indicator 1 is on while the room is
  above 28.0 C. The brewer can change these rules from the web app.
- Fail loud: if a sensor stops answering, its channel reports a fault and the LED of any
  rule on that channel turns on.
- In manual mode the LEDs follow the web app. If the gateway link is lost for 60 seconds the
  node goes back to automatic mode by itself.
- A hardware watchdog (15 s) resets the node if the main loop hangs.

Sensors and outputs are not hard coded anywhere above the node's driver layer. A node
reports typed channels and indicators, and the cloud and web app render whatever it
reports (ADR-0004). The same rule evaluation code exists in C (`ab_rule_eval`) and
TypeScript (`evaluateRule`), and tests check that they agree.

**Status on hardware:** at the milestone (Nov 20) one node ran end to end on the nRF52840's on-chip temperature sensor (`overlay-demo.conf`). Both nodes are now registered and report through gateway `gw-autobrew01` with the breadboard wiring in section 2.3. **TO FILL:** final sensor wiring of node A and node B.

### 2.3 Circuits

Pins of our breadboard, found and verified by Daniel's bring-up sketch
(`firmware/node-nrf52840/bringup/breadboard_test/breadboard_test.ino`) and set in
`firmware/node-nrf52840/boards/promicro_nrf52840_nrf52840_uf2.overlay`. Board pins are as
printed on the Pro Micro (`024` = P0.24).

| Function      | nRF pin | Board pin      | Connection                                          |
| ------------- | ------- | -------------- | --------------------------------------------------- |
| Indicator 0   | P0.02   | 002            | red LED (brew temperature), series resistor to GND  |
| Indicator 1   | P1.15   | 115            | blue LED (room temperature), series resistor to GND |
| DS18B20 data  | P0.24   | 024            | probe data wire, 4.7 kohm pull-up to 3.3 V          |
| DS18B20 power |         | VCC 3.3 V, GND | red to VCC, black to GND                            |
| SHT30 SDA     | P0.06   | 006            | SHT30 SDA (white wire)                              |
| SHT30 SCL     | P0.08   | 008            | SHT30 SCL (yellow wire)                             |
| SHT30 power   |         | VCC 3.3 V, GND | ADDR low, I2C address 0x44                          |

Everything runs at 3.3 V from the board's VCC pin, powered over USB. The gateway is an
ESP32-S3-DevKitC-1 (N16R8) powered over USB with no extra wiring. **TO FILL:** a photo or
schematic of each node's breadboard.

### 2.4 ESP32-S3 gateway

The gateway firmware (`firmware/gateway-esp32s3/`, ESP-IDF 5.5.6) does five jobs:

1. **BLE central.** It connects only to nodes it has bonded with, checks each link's
   identity three ways (bond, identity address, node ID in the capabilities frame), and
   subscribes to telemetry, state and command acks.
2. **MQTT link.** One MQTT 5 connection to AWS IoT Core over TLS 1.2 with its own X.509
   certificate. Its certificate and the IoT endpoint live in encrypted flash (NVS), never in
   the repo.
3. **Translation.** It turns the nodes' binary BLE frames into versioned JSON messages and
   publishes each to that node's own topic.
4. **Command routing.** It receives commands from the cloud and writes each one only to the
   node the command names (section 2.9).
5. **Offline buffer.** When Wi-Fi or MQTT is down it stores readings in flash and uploads
   them later (section 2.11).

Wi-Fi, MQTT and BLE all reconnect on their own with exponential backoff and jitter (1 s up
to 60 s). Wi-Fi credentials are entered once from a phone over BLE (Espressif provisioning,
security scheme 2).

### 2.5 BLE communication

- The node is a GATT peripheral with an AutoBrew service: Telemetry, State and Command Ack
  characteristics (notify), a Command characteristic (write) and a Capabilities
  characteristic (read). The layout is in `firmware/protocol/README.md`.
- Frames are packed little-endian binary (ADR-0002) defined once in
  `firmware/protocol/autobrew_protocol.h`, which both firmwares include. Values are sent as
  integers in ten-thousandths of the unit.
- Security (ADR-0006): every characteristic needs an encrypted and authenticated link (LE
  Secure Connections, level 4). Pairing uses a random 6-digit passkey that the node
  generates on first boot. A node only accepts a new pairing in a 120 second window after it
  is powered on while unbonded, and locks the window after 3 wrong passkeys. After bonding it
  only accepts its own gateway.
- Pairing starts from the web app: the owner enters the passkey from the node's label, the
  command goes to the gateway, and the owner power-cycles the node.

### 2.6 AWS services

| Service            | What we use it for                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| IoT Core           | MQTT broker for the gateway, one Thing and certificate per gateway, a policy that limits each gateway to its own topics                            |
| IoT Rules          | Forward every uplink message (telemetry, state, backfill, acks, status) to the ingest Lambda, with an SQS dead letter queue                        |
| Lambda             | One function per API route plus the ingest function, all TypeScript                                                                                |
| DynamoDB           | One table for nodes, latest status, history, commands, ownership and rate limits (ADR-0003), encrypted with our KMS key, point in time recovery on |
| API Gateway        | REST API with a Cognito authorizer, request validation, throttling and a regional WAF                                                              |
| Cognito            | User accounts, email confirmation, sign-in                                                                                                         |
| S3 and CloudFront  | Hosting the web app over HTTPS                                                                                                                     |
| Secrets Manager    | The LLM API key and the history cursor signing key                                                                                                 |
| CloudWatch and SNS | Logs and alarms (dead letter queue depth, denied publishes)                                                                                        |

Everything is defined in AWS CDK (TypeScript) in `cloud/infra/` and checked with cdk-nag.

### 2.7 APIs

The REST API is documented in `docs/api/openapi.yaml` (OpenAPI 3.1, generated from the
route table in `shared/src/api/routes.ts`, with every request parameter and response). Base
path `/v1`.

| Method and path                                     | Auth | Purpose                                                                          |
| --------------------------------------------------- | ---- | -------------------------------------------------------------------------------- |
| `GET /health`                                       | no   | Liveness check                                                                   |
| `GET /nodes`                                        | yes  | My nodes with latest readings and control state                                  |
| `POST /nodes/claim`                                 | yes  | Add a node with its node ID and claim code                                       |
| `GET /nodes/{nodeId}`                               | yes  | One node's detail                                                                |
| `DELETE /nodes/{nodeId}`                            | yes  | Remove a node from my account                                                    |
| `GET /nodes/{nodeId}/history`                       | yes  | Readings over a time range (up to 31 days, paged)                                |
| `GET /nodes/{nodeId}/settings`, `PATCH`             | yes  | Node name, channel/indicator labels and hidden (no sensor fitted) channels       |
| `POST /nodes/{nodeId}/commands`                     | yes  | Send a command (mode, indicator, rule, report interval, identify, start pairing) |
| `GET /nodes/{nodeId}/commands`, `/commands/{cmdId}` | yes  | Recent commands and the result the node reported                                 |
| `POST /assistant/chat`                              | yes  | Ask the AI assistant (read only)                                                 |

Every node route checks that the signed-in user owns that node. A node you don't own gets
404, the same as a node that doesn't exist. Errors always have the same shape
`{error: {code, message, requestId}}` with no internal details.

### 2.8 How sensor data reaches the dashboard

1. The node samples its sensors and sends a telemetry frame over the encrypted BLE link.
2. The gateway checks the frame came from that link's verified node, adds its receive time,
   and publishes JSON to `autobrew/v1/gw/{gatewayId}/node/{nodeId}/telemetry`.
3. IoT Core accepts it only because the gateway's certificate and policy allow that topic.
4. An IoT Rule passes the raw message to the ingest Lambda. Ingest validates it against the
   shared schema, checks the node is bound to that gateway, and writes a history record
   (`NODE#id`, `TS#time`) and updates the node's `LATEST` record. A late or duplicate message
   can never overwrite newer data.
5. The web app polls `GET /v1/nodes` and `GET /v1/nodes/{nodeId}/history` through
   CloudFront and API Gateway and shows the readings, the mode, the LED states and the time
   of the last update.

### 2.9 How a command reaches the correct node

1. The user clicks, for example, "Manual" on a node's page. The web app sends
   `POST /v1/nodes/{nodeId}/commands`.
2. API Gateway checks the Cognito token. The Lambda checks it again, checks the user owns the
   node, validates the command against an allowlist, gives it a sequence number and an
   expiry, stores it as pending, and publishes it to that node's topic only:
   `autobrew/v1/gw/{gatewayId}/node/{nodeId}/cmd`.
3. The gateway takes the node ID from the topic, checks the body names the same node, finds
   the BLE link whose verified identity is that node, and writes the command frame only to
   that link. If that node is not connected, it reports `node_unreachable` and never tries
   another node. If the node's command queue is full it retries a few times first.
4. The node checks the frame is addressed to its own ID, that the sequence number is new
   (no replays) and the command is not expired, applies it, and sends an ack with its new
   state.
5. The gateway publishes the ack, ingest stores it, and the web app shows "Confirmed by the
   node" with the state the node reported, or a clear error or timeout. The web app never
   shows a change as done before the node confirms it.

A command for one node can't change another: the API publishes on one node's topic, the
gateway routes by verified identity, and the node rejects any frame with someone else's ID.

### 2.10 Authentication and accounts

- Accounts are Amazon Cognito users. Sign-up needs an email address and a password of at
  least 16 characters, and the email is confirmed with a code. Sign-in uses SRP, so the
  password itself is never sent.
- The web app keeps tokens in memory only (never `localStorage`), and signing out clears all
  cached data.
- API Gateway's Cognito authorizer rejects requests without a valid access token, and each
  Lambda verifies the token again with `aws-jwt-verify`. Protected routes return 401
  without a token.
- Adding a node needs its node ID and its 16-character claim code (80 bits, created by `npm run provision` when the node is registered, stored only as a scrypt hash), so nobody can claim a node by guessing its ID. Claims
  are rate limited.
- MFA is off for the course release (ADR-0009).

### 2.11 Web application

React, TypeScript and Vite (`web/`), served from S3 through CloudFront. It works on phones,
tablets and desktops (we test at 375, 768 and 1280 pixels wide with Playwright and check
accessibility with axe).

| Page                                                                             | Address                                    | Sign-in needed |
| -------------------------------------------------------------------------------- | ------------------------------------------ | -------------- |
| Home (application, sensors, outputs, what runs automatically)                    | `/`                                        | no             |
| Team (members and what each built)                                               | `/team`                                    | no             |
| References (libraries, APIs, services, AI tools)                                 | `/references`                              | no             |
| Architecture (diagram of nodes, gateway, AWS and web app)                        | `/architecture`                            | no             |
| Sign in, Create account, Confirm email                                           | `/login`, `/register`, `/register/confirm` | no             |
| Dashboard (every node as its own card)                                           | `/dashboard`                               | yes            |
| Add a node                                                                       | `/nodes/claim`                             | yes            |
| Node detail (readings, history, control, alert rules, commands, labels, pairing) | `/nodes/{nodeId}`                          | yes            |
| Assistant                                                                        | `/assistant`                               | yes            |
| Account                                                                          | `/account`                                 | yes            |

The node page shows the device-reported mode and LED states, lets the user switch between
automatic and manual, turn LEDs on or off in manual mode, edit each alert rule, and shows
every command's result as reported by the node. Readings that are stale, offline or faulted
are labelled as such, and any failed request shows a clear message with a retry button.

Each node has only the sensors fitted to it (for example only the DS18B20, or only the
SHT30). In **Names and labels** the owner can mark a reading as "no sensor fitted"; that
reading is then left out of the dashboard, the charts, the alerts and the assistant's data,
so a sensor that will never be there doesn't show a permanent "No reading" fault. This is a
cloud-side display setting (`hiddenChannels` in the node settings); the node still reports the channel as faulted, so the owner should also switch off any alert rule that uses it (under **Alert rules**), or the node's own LED stays on.

### 2.12 HTTPS (ECE 513)

- The web app and the API are only reachable over HTTPS. CloudFront redirects HTTP to HTTPS
  and sends HSTS, a strict Content Security Policy and other security headers.
- The API is reached at the same CloudFront address (`/v1/...`), so sign-in, data and
  commands all go over HTTPS. The API Gateway endpoint itself only accepts TLS 1.2 or 1.3.
- The gateway talks to AWS IoT Core over TLS 1.2 with mutual certificate authentication and
  a pinned Amazon root CA.
- Even the local development servers run HTTPS only (ADR-0011).
- Known limit: the site still uses CloudFront's default certificate, which lets very old
  clients use TLS 1.1. A custom domain with our own certificate fixes this (threat model,
  TB3).

### 2.13 Offline data recovery (ECE 513)

1. While Wi-Fi or MQTT is down the gateway keeps receiving BLE readings from both nodes and
   appends each one to a ring buffer in an 8 MiB flash partition. Each record holds the
   node ID (in the frame), the receive time and the reading. That is room for about 3.8 days
   of readings from two nodes at one reading every 10 seconds, far more than 5 minutes.
2. When the connection comes back, the gateway publishes live readings right away and
   uploads the buffer oldest first to each node's `backfill` topic, in batches of up to 50
   readings with their original timestamps. A record is deleted only after IoT Core confirms
   it.
3. Ingest stores each recovered reading as its own history record (`TS#<original time>`,
   `src=backfill`). It never touches the node's latest status, so old data can't replace new
   data, and a reading sent twice is stored once.
4. The history chart in the web app draws recovered readings as a dashed purple line with
   hollow markers and counts them, so they are easy to tell apart from live data.

**Status:** this is covered by host tests (flash store, backfill batching, retries), the
cloud ingest tests and the simulator's "gateway outage and backfill" scenario. **TO FILL:**
the 5 minute disconnect test on the real gateway, with screenshots of the recovered records
in DynamoDB and the chart.

### 2.14 AI device assistant (extra credit)

- **Model:** GPT 6 Luna (`gpt-6-luna`, at the lowest thinking mode), called through the
  OpenAI API (`https://api.openai.com/v1`). We chose it to get a cost-effective frontier
  language model for the answers. Requests go through a standard OpenAI-compatible API
  gateway, so the assistant works with any provider that offers an OpenAI-compatible Chat
  Completions API. The model ID is set with the CDK context value `llmModelId`, and every
  answer shows the model ID under it. The API key is kept in AWS Secrets Manager.
- **How device data gets to the model:** when a user asks a question, the
  `assistantChat` Lambda first checks the user's token and which nodes they own. It then
  reads from DynamoDB, for the user's own nodes only, each node's latest readings, mode,
  LED states, faults and alert rules, the status of its gateway, and the last 24 hours of
  history summarized per channel (min, max, mean, first, last, hourly means and gaps). This
  data is put into the prompt as escaped JSON inside a fenced block that the system message
  says is data, not instructions. Then the model is called.
- **Read only:** the model gets no tools and the Lambda has no permission to send commands.
  Device changes still go through the normal authenticated command API.
- **Answers:** the model must name the device and the values it used. The API fills in the
  cited values from stored data and drops any citation of a node the user doesn't own. If
  the data can't answer the question, the answer is "The data doesn't support that." and the
  web app marks it "Not answered from your data".
- Limits: 20 questions per 15 minutes and 100 per day per user.
- Full details, safety controls and the eval results with the mock model are in
  `docs/assistant.md`.

**Status:** deployed in AWS and answering with GPT 6 Luna (`gpt-6-luna`) through the
OpenAI API. A typical question uses about 1,000 prompt tokens and 100 answer tokens.

## 3. File descriptions

Only the files that matter for understanding the system are listed. Each folder also has
a README with more detail.

### Node firmware (`firmware/node-nrf52840/`)

| File                                                | Purpose                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `src/main.c`                                        | Boot sequence and main loop: sampling, alert rules, command queue, link supervision, watchdog                            |
| `src/ble.c`                                         | GATT service, pairing window, passkey security, accept list                                                              |
| `src/sensors.c`                                     | Sensor layer: DS18B20 and SHT30 drivers, simulated sensors, on-chip temperature fallback                                 |
| `src/indicators.c`                                  | Drives the indicator LEDs and the identify blink                                                                         |
| `src/storage.c`                                     | Saves the command counters, settings and pairing passkey in flash                                                        |
| `src/shell_cmds.c`                                  | USB console commands `autobrew label`, `status`, `unpair`                                                                |
| `src/uf2_touch.c`                                   | Reboots into the UF2 bootloader when the USB port is opened at 1200 baud                                                 |
| `src/core/ab_ctrl.c`                                | Control engine: modes, alert rules, fail-loud faults, link-loss fallback (pure C, host tested)                           |
| `src/core/ab_cmd_proc.c`                            | Command checks in order: decode, target ID, replay, capability, mode, persist, apply                                     |
| `src/core/ab_util.c`                                | Settings encoding, value conversion, passkey generation, simulator                                                       |
| `boards/promicro_nrf52840_nrf52840_uf2.overlay`     | Pin assignments for LEDs and sensors                                                                                     |
| `bringup/breadboard_test/breadboard_test.ino`       | Daniel's Arduino bring-up test: reads both sensors over USB serial to prove the wiring before flashing the real firmware |
| `prj.conf`, `overlay-demo.conf`, `overlay-sim.conf` | Build settings: normal, milestone demo (on-chip temperature), simulated sensors                                          |

### Shared BLE protocol (`firmware/protocol/`)

| File                  | Purpose                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------- |
| `autobrew_protocol.h` | Every BLE frame, its encoder and decoder, and the rule evaluation, used by both firmwares |
| `README.md`           | GATT layout, frame formats and the command processing order                               |

### Gateway firmware (`firmware/gateway-esp32s3/`)

| File                                                  | Purpose                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `main/gw_app.c`                                       | Core task: connects BLE, MQTT, the router and the offline store; sends acks; retries commands when a node's queue is full |
| `main/app_main.c`, `main/gw_config.c`                 | Startup and loading the gateway's configuration and certificates from encrypted flash                                     |
| `components/router/router.c`                          | Command routing (which node gets a command) and translation between BLE frames and JSON (pure C, host tested)             |
| `components/ble_central/ble_central.c`                | NimBLE central: scanning, bonding, identity checks, discovery, command writes, pairing windows                            |
| `components/mqtt_link/mqtt_link.c`                    | MQTT 5 over mutual TLS to IoT Core with Last Will and reconnect backoff                                                   |
| `components/offline_store/ostore.c`, `ostore_flash.c` | Flash ring buffer for readings during an outage                                                                           |
| `components/offline_store/backfill.c`                 | Uploads buffered readings in batches after reconnecting                                                                   |
| `components/timekeeping/`                             | Keeps UTC time from SNTP and converts receive times                                                                       |
| `components/provisioning/provisioning.c`              | Wi-Fi setup over BLE and Wi-Fi reconnects                                                                                 |
| `components/ab_core/`                                 | Bounded JSON writer and parser, topic and ID helpers                                                                      |
| `tools/provision_gateway.py`                          | Builds the encrypted settings image with the gateway's certificate                                                        |
| `test/host/`                                          | Unity tests that run the pure C parts on a PC (`npm run test:gateway`)                                                    |

### Cloud backend (`cloud/`)

| File                                        | Purpose                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `lambdas/handlers/api.ts`                   | Lambda entry point for every API route                                                     |
| `lambdas/handlers/ingest.ts`                | Lambda entry point for the IoT Rules                                                       |
| `lambdas/core/router.ts`                    | Matches a route, checks the token, validates input, checks node ownership                  |
| `lambdas/core/handlers.ts`                  | One handler per API operation                                                              |
| `lambdas/core/commands.ts`                  | Command path: allowlist, capability check, sequence number, publish to the node's topic    |
| `lambdas/core/ingest.ts`                    | Validates device messages and writes them to DynamoDB                                      |
| `lambdas/core/claim-code.ts`                | Claim code hashing and checking                                                            |
| `lambdas/core/rate-limits.ts`               | Per-user and per-node limits                                                               |
| `lambdas/core/assistant*.ts`                | AI assistant: data retrieval, prompt building, answer checks                               |
| `lambdas/adapters/aws/`                     | DynamoDB, IoT publish, Cognito token check, Secrets Manager, logging                       |
| `lambdas/adapters/llm/openai-compatible.ts` | The only code that talks to an LLM provider                                                |
| `infra/lib/*-stack.ts`                      | CDK stacks: data, auth, IoT, API, web, assistant                                           |
| `infra/lib/http-security.ts`                | One TLS policy and set of security headers for CloudFront and local servers                |
| `infra/lib/waf.ts`                          | Regional WAF rules for the API                                                             |
| `local/`                                    | Local version of the backend: API server, rule bridge, simulated gateway, Mosquitto config |

### Shared contracts (`shared/src/`)

| File                                                                              | Purpose                                                                                                                          |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `device/messages.ts`, `device/command.ts`                                         | Schemas for every MQTT message and command                                                                                       |
| `catalog.ts`                                                                      | Sensor kinds, units and ranges                                                                                                   |
| `topics.ts`, `ids.ts`                                                             | MQTT topic and ID formats                                                                                                        |
| `storage.ts`                                                                      | How messages map to DynamoDB items                                                                                               |
| `api/routes.ts`, `api/dto.ts`, `api/views.ts`, `api/settings.ts`, `api/errors.ts` | API routes, request and response shapes, owner settings (labels, hidden channels), uniform error codes, item to response mapping |

### Web application (`web/src/`)

Everything the browser loads comes from the `web/` folder: `web/index.html` (the page shell), `web/public/zod-config.js` (sets zod's no-eval mode for our strict CSP), the React pages and components in `web/src/`, the stylesheet
`web/src/styles/global.css` and `web/public/favicon.svg`. `npm run build:web` compiles
them into the HTML, CSS and JavaScript files that CloudFront serves; that build output is
generated, so it is not stored in the repo. The live site's `config.json` is written at
deploy time by the web stack (`cloud/infra/lib/web-stack.ts`).

| File                                                                               | Purpose                                                                                                                |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `App.tsx`                                                                          | Routes (each page loads on demand) and app-wide providers                                                              |
| `main.tsx`                                                                         | Loads `config.json`, picks the sign-in service, starts the app                                                         |
| `components/node/NodeCard.tsx`                                                     | One node's dashboard card: readings, mode, indicators, last update                                                     |
| `domain/nodeView.ts`                                                               | Builds what a node shows: visible channels (hides "no sensor fitted"), alerts, stale/offline state                     |
| `commands/useCommandRunner.ts`                                                     | Sends a command and waits for the node's ack or a timeout                                                              |
| `auth/cognitoAuth.ts`                                                              | Cognito sign-up, confirm and sign-in (SRP), tokens in memory                                                           |
| `api/client.ts`, `api/endpoints.ts`, `api/queries.ts`                              | API calls, response validation, polling                                                                                |
| `pages/DashboardPage.tsx`                                                          | One card per node                                                                                                      |
| `pages/NodeDetailPage.tsx`                                                         | A node's readings, history, controls, rules, commands and labels                                                       |
| `components/node/ControlPanel.tsx`                                                 | Automatic/manual switch and LED buttons, shows only reported state                                                     |
| `components/node/RulesPanel.tsx`                                                   | Editing alert rules                                                                                                    |
| `components/node/HistoryChart.tsx`                                                 | History chart that marks recovered and missing readings                                                                |
| `pages/AssistantPage.tsx`                                                          | AI assistant chat                                                                                                      |
| `pages/HomePage.tsx`, `TeamPage.tsx`, `ReferencesPage.tsx`, `ArchitecturePage.tsx` | Project pages                                                                                                          |
| `content/references.ts`, `content/team.ts`                                         | Text for the References and Team pages                                                                                 |
| `mocks/`, `dev/DevPanel.tsx`, `dev/testGuide.ts`                                   | Simulated backend and the Testing Tools panel for development, tests and the public demo (not in the production build) |
| `components/SystemDiagram.tsx`, `components/ContributionTable.tsx`                 | Connection diagram (Home and Architecture pages) and team contribution table (Home and Team pages)                     |

### Tools (`tools/`)

| Folder         | Purpose                                                                  |
| -------------- | ------------------------------------------------------------------------ |
| `provision/`   | Creates a gateway's IoT Thing and certificate and registers nodes in AWS |
| `simulator/`   | Generates realistic device traffic and fault scenarios for tests         |
| `secret-scan/` | Secret scanner used by git hooks, CI and the submission packager         |
| `devca/`       | Development certificates for local HTTPS and MQTT                        |

## 4. Results

### 4.1 What we showed working on real hardware

- Account sign-up, email confirmation and sign-in on the deployed site.
- Adding a node with its claim code and pairing it from the web app.
- Node to gateway over encrypted BLE, gateway to AWS IoT Core over MQTT 5 with mutual TLS.
- Readings stored in DynamoDB and shown live on the dashboard.
- Mode and LED commands from the web app reaching the node.
- The node read its on-chip temperature for this demo (section 2.2).
- Since then: the second node is registered, and both nodes report through the same gateway (gw-autobrew01) to the dashboard.

### 4.2 Automated test results

Run on 2026-12-11 on `main` (the submitted code):

| Suite                                                  | Command                  | Result                                     |
| ------------------------------------------------------ | ------------------------ | ------------------------------------------ |
| Shared contracts                                       | `npm test` (shared)      | 89 passed                                  |
| Cloud backend (unit, CDK stack tests, assistant evals) | `npm test` (cloud)       | 175 passed                                 |
| Web app (unit)                                         | `npm test` (web)         | 67 passed                                  |
| Simulator                                              | `npm test` (simulator)   | 100 passed                                 |
| Secret scanner                                         | `npm test` (secret-scan) | 125 passed                                 |
| Dev certificates                                       | `npm test` (devca)       | 14 passed                                  |
| Web app end to end at 3 screen sizes                   | `npm run test:e2e`       | 84 passed                                  |
| Gateway firmware (host, Unity)                         | `npm run test:gateway`   | 44 passed                                  |
| Node firmware (host)                                   | `npm run test:node-fw`   | 17 tests, 2538 checks passed               |
| CDK synth with cdk-nag                                 | `npm run synth`          | all 6 stacks synthesize, no cdk-nag errors |
| API description                                        | `npm run lint:openapi`   | valid                                      |
| Gateway build                                          | `idf.py build`           | builds with no warnings                    |

### 4.3 Screenshots and recorded readings

**Simulated evidence (the public demo).** These were taken from the demo at `/demo/`, which
runs the real web app on the simulator's two fermenters, so all of them show simulated
data (most also show the yellow "Demo mode" bar). The simulated fermenters report a
different sensor and output set from our real nodes (specific gravity, airlock activity, a
buzzer and an RGB LED). That is expected: the app shows whatever channels and outputs a node
reports (ADR-0004). They show the web side of each rubric item.

| What it shows                                                                                           | Screenshot                                                                                  |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Both nodes as separate cards with readings, mode, indicator state and last update                       | ![Dashboard with both nodes](docs/images/results/01-dashboard-both-nodes.png)               |
| Automatic control: node A out of range, its indicators (LED and simulated buzzer) turned on by the rule | ![Automatic alert on the dashboard](docs/images/results/02-automatic-alert-dashboard.png)   |
| The same alert on node A's page (banners, chart crossing the alert limit)                               | ![Automatic alert on the node page](docs/images/results/03-automatic-alert-node-detail.png) |
| Manual control: manual mode, LED turned on, "Confirmed by the node" with the reported state             | ![Manual control confirmed](docs/images/results/04-manual-control-confirmed.png)            |
| Device-specific command: node A in manual with its LED on, node B unchanged in automatic                | ![Command to node A only](docs/images/results/05-command-to-node-a-only.png)                |
| Commands the node refused, each with its reason                                                         | ![Refused commands](docs/images/results/06-refused-commands.png)                            |
| Offline recovery: readings recovered after a gateway outage (dashed, original times)                    | ![Recovered readings chart](docs/images/results/07-offline-recovery-chart.png)              |
| Recorded readings from node A as a table (each chart's "Show data table")                               | ![Node A readings table](docs/images/results/08a-readings-table-node-a.png)                 |
| Recorded readings from node B as a table                                                                | ![Node B readings table](docs/images/results/08b-readings-table-node-b.png)                 |
| Sensor fault: no reading shown as a fault and the alert turned on                                       | ![Sensor fault](docs/images/results/09-sensor-fault.png)                                    |
| Responsive layout: the Team page at phone width                                                         | ![Team page on a phone](docs/images/results/10-team-page-phone.png)                         |

**HTTPS (checked on the live site, Dec 10):**

```
$ curl -sI http://dk9pw0j8in9b.cloudfront.net/
HTTP/1.1 301 Moved Permanently
Location: https://dk9pw0j8in9b.cloudfront.net/

$ curl -sI https://dk9pw0j8in9b.cloudfront.net/
HTTP/1.1 200 OK
Strict-Transport-Security: max-age=63072000; includeSubDomains; preload

$ curl -s -o /dev/null -w "%{http_code}" https://dk9pw0j8in9b.cloudfront.net/v1/nodes
401   (no sign-in token: protected route refused)
```

**Real hardware, TO FILL** before submission:

- [ ] Both nodes on the breadboard (photo).
- [ ] Automatic control on the real node: a reading out of range and the LED on (photo).
- [ ] The dashboard with both real nodes, and a command to node A that leaves node B
      unchanged.
- [ ] Offline recovery: the gateway log during the 5-minute outage, `src=backfill` items in
      DynamoDB, and the dashed recovered section of the history chart.
- [ ] AI assistant: an answer about node A, one about node B, and one it can't answer.

## 5. Lessons learned

- We learned that testing the C firmware and the TypeScript cloud against the same contract
  is worth the effort, because a test that feeds the gateway's real JSON output through the
  real ingest code caught mismatches before we ever powered a board.
- We learned that a simulator can't replace hardware for library behavior, since our
  gateway code passed all of its host tests but failed on the first real node because of how
  NimBLE reports descriptor handles.
- We learned to read the limits of a cloud account before designing around a service,
  because our new AWS account was locked to one Region and that ruled out the CloudFront
  WAF we had already built.
- We learned that cheap clone boards do not always match the reference design, as shown by
  the P0.13 power switch pin that broke USB on our Pro Micro and the press-fit headers that
  made the reset pin unreliable.
- We learned that BLE security settings affect each other, because the IO capability we
  needed for passkey pairing with the nodes stopped the phone from pairing for Wi-Fi setup.
- We learned that showing only the state a device reports, and never assuming a command
  worked, makes the app more honest and much easier to debug.
- We learned that keeping secrets out of the repo is easiest when it is automatic, so
  certificates are generated into a git-ignored folder and a scanner runs on every commit.

## 6. Challenges and how we solved them

- **The gateway could not subscribe to the node's notifications.** On the first real node
  every link failed with "missing CCCD". NimBLE's descriptor callback reports the start of
  the discovery range instead of the characteristic a descriptor belongs to. We fixed it by
  assigning each descriptor to the closest characteristic value handle below it, which is
  how GATT lays them out, and then the node bonded and its readings reached DynamoDB.
- **The nRF boards were hard to reflash.** The nRF boards were extremely difficult to
  control properly. After being flashed once, it was very difficult to flash firmware onto them
  again because doing so required putting voltage on specific pins of the nRF board.
- **The breadboard connections were unreliable.** The breadboard connections themselves
  were very unreliable, constantly losing contact. This was fixed by soldering the contacts
  onto the nRF, or crimping them if soldering wasn't appropriate.
- **Food-safe sensors were expensive.** We struggled to find sensors that are food safe for
  use within the bottle. While viable food sensors were eventually located, we chose to
  purchase non-food-safe versions due to the cost of the food-safe versions. In a full
  commercial release, sensors with food-safe housing can be swapped out for the existing
  non-food-safe ones.
- **USB connections kept dropping.** There was an initial difficulty in connecting both the
  nRF and ESP-32 to my machine for testing, causing connections to be randomly lost. This
  was discovered to be a USB-C cable that is either faulty or had poor fit in either the PC
  or embedded hardware. Upon discarding the faulty cable and using a new one, this issue
  vanished.
- **A board pin broke USB.** Driving P0.13 to high on my nRF modules breaks their USB
  communication. In the nice!nano design, this is supposed to switch on external power. To
  work around this issue, we did not utilize the pin in designs and instead left it empty.
- **Our AWS account only allowed one Region.** The new account was limited to us-east-2,
  but a CloudFront WAF can only be created in us-east-1. We wrote ADR-0013, moved every stack
  to us-east-2, dropped the edge WAF and kept the regional WAF, throttling and Cognito
  authorizer on the API.
- **Wi-Fi setup over BLE failed.** The gateway uses the KeyboardOnly IO capability for
  passkey pairing with the nodes, and with that the provisioning phone app could not pair,
  so every write failed with "Insufficient Authentication". We turned off forced link
  encryption for provisioning only. The Wi-Fi password is still protected by Espressif's
  security scheme 2 (SRP6a and AES-GCM), and node pairing still uses LESC passkey security.
- **The IoT policy would have refused the gateway.** The gateway publishes its status and
  its Last Will as retained messages, which IoT Core only allows with `iot:RetainPublish`.
  We found the missing permission before testing on hardware and granted it on the status
  topic only.
- **A test failed only sometimes.** A local test depended on a retained Last Will left on
  the broker by an earlier run. We reproduced it on purpose and cleared the retained status
  before each run instead of loosening the test.

## 7. Team contributions

Each row is one part of the project and adds up to 100%.

| Component               | Will Bender | Cayden Hearne | Daniel Hoffmeister | Total |
| ----------------------- | ----------- | ------------- | ------------------ | ----- |
| Hardware                | 15%         | 15%           | 70%                | 100%  |
| Firmware                | 50%         | 0%            | 50%                | 100%  |
| AWS and cloud backend   | 80%         | 10%           | 10%                | 100%  |
| Web page and web app    | 80%         | 10%           | 10%                | 100%  |
| Documentation           | 33⅓%        | 33⅓%          | 33⅓%               | 100%  |
| Demonstrations (videos) | 33⅓%        | 33⅓%          | 33⅓%               | 100%  |

Roles: Will Bender (system architecture, AWS backend, web app, half of the firmware),
Cayden Hearne (electronics and mechanical engineering), Daniel Hoffmeister (hardware and
half of the firmware). The same table is on the web app's Team page.

## 8. References

### Hardware and firmware

- Nordic nRF52840 and nRF Connect SDK: https://www.nordicsemi.com/Products/nRF52840
- Zephyr RTOS documentation: https://docs.zephyrproject.org/
- Espressif ESP32-S3 and ESP-IDF: https://www.espressif.com/en/products/socs/esp32-s3 and
  https://docs.espressif.com/projects/esp-idf/
- Apache NimBLE (BLE stack in ESP-IDF): https://github.com/apache/mynewt-nimble
- ESP-MQTT: https://github.com/espressif/esp-mqtt
- Adafruit nRF52 UF2 bootloader: https://github.com/adafruit/Adafruit_nRF52_Bootloader
- Unity test framework (bundled with ESP-IDF): https://github.com/ThrowTheSwitch/Unity
- Breadboard bring-up sketch (Arduino): Adafruit nRF52 Arduino core
  https://github.com/adafruit/Adafruit_nRF52_Arduino, OneWire
  https://github.com/PaulStoffregen/OneWire, DallasTemperature
  https://github.com/milesburton/Arduino-Temperature-Control-Library and Adafruit SHT31
  https://github.com/adafruit/Adafruit_SHT31

### Cloud and APIs

- AWS IoT Core, AWS Lambda, Amazon DynamoDB, Amazon API Gateway, Amazon Cognito, Amazon
  CloudFront, Amazon S3, AWS Secrets Manager: https://docs.aws.amazon.com/
- AWS CDK: https://docs.aws.amazon.com/cdk/
- cdk-nag: https://github.com/cdklabs/cdk-nag
- AWS SDK for JavaScript v3: https://github.com/aws/aws-sdk-js-v3
- aws-jwt-verify: https://github.com/awslabs/aws-jwt-verify
- Powertools for AWS Lambda (TypeScript) logger: https://docs.powertools.aws.dev/lambda/typescript/
- MQTT.js (local stack and simulated gateway): https://github.com/mqttjs/MQTT.js
- OpenAI-compatible Chat Completions API (assistant): https://platform.openai.com/docs/api-reference/chat
- OpenAPI 3.1: https://spec.openapis.org/oas/v3.1.0 and Redocly CLI: https://redocly.com/docs/cli/

### Web application

React, React Router, TanStack Query, Zod, AWS Amplify Auth, Vite, TypeScript, Vitest,
Testing Library, Mock Service Worker, Playwright and axe-core. Every library with its link
and what we use it for is on the web app's References page (`/references`, source
`web/src/content/references.ts`).

### Local development

Docker Compose, Eclipse Mosquitto, DynamoDB Local, cognito-local, NGINX and OpenSSL (links
on the References page).

### Standards we followed

OWASP ASVS 4.0, ETSI EN 303 645, WCAG 2.1, CycloneDX (SBOM via `npm sbom`).

### Tutorials

We did not follow external guides or tutorials for this project. The starting architecture
came from a team member's prior IT experience at a company that hosted its infrastructure on
AWS: CloudFront to host the site, enforce HTTPS, add web security features and give reliable
hosting, and Cognito for robust user authentication with email verification. When a
deployment problem came up, we gave Gemini Neon (High) the relevant context and a
description of the problem. We found this gave more reliable and accurate answers than
following someone else's guide, which worked for its author but could have unforeseen
issues in our setup. The official documentation and datasheets we relied on are listed
above and on the web app's References page.

### AI tools

- **Embedded chatbot: GPT 6 Luna (lowest thinking mode).** Chosen to supply a
  cost-effective frontier language model for the assistant's responses. Responses are
  routed through a standard OpenAI-compatible API gateway.
- **Claude Opus 5.5 (Medium) with Claude Code:** primary programming assistance and direct
  queries to documentation. An orchestrator model worked with the team, and we aligned our
  technical design with it to validate it. The orchestrator was fed directories containing
  the official documentation of each library and service we used, and it was required to
  reference that documentation for every change it proposed. Once a design was validated,
  the orchestrator dispatched design changes and jobs to subagents. It was specifically
  instructed to find and resolve issues in the architecture the team started from
  (CloudFront to serve the site, Cognito sign-in, and so on).
- **Gemini Neon (High):** used as a research agent, and to double-check the output of a
  different model when an answer was unclear.
- **ChatGPT Astra 6.2 (Medium):** used mainly for research and architecture review. Its
  outputs were too verbose and needed too much interpretation to be fully useful, so we
  dropped it in favor of Opus 5.5 and Gemini Neon.

How we kept AI-assisted work trustworthy:

- **People approved every outward step.** The AI could not push code, deploy to AWS or
  flash hardware on its own; each of those needed an explicit go-ahead from a team member
  in the conversation, and we reviewed the changes first.
- **Tests were the gate, not the AI's word.** Every change had to pass the unit tests,
  the end-to-end browser tests at three screen sizes, the firmware host tests and GitHub
  CI (including Semgrep and cdk-nag). The AI was not allowed to weaken a test to make it
  pass; when a test was flaky we fixed the cause (section 6).
- **Credentials are handled by people.** Keys and certificates are entered by a person
  directly into AWS Secrets Manager or the gateway's encrypted flash (a key once pasted into
  a chat was replaced). Hooks on the AI tool redact anything that looks like a key, and our
  secret scanner runs on every commit, on every push and on the submission archive.
- **Decisions are written down.** Each significant design choice the AI proposed was
  recorded as a decision record (`docs/decisions/`) and checked against our threat model
  (`docs/security/threat-model.md`) before we accepted it.
- **Independent review.** Near the end, a separate AI reviewer graded the project against
  the course rubric without changing anything. We fixed its findings and had it check the
  fixes again (section 11 lists where each rubric item is implemented).
- **We can explain what we submit.** Each of us reviewed the parts we own and can explain
  and demonstrate them, including code written with AI help.

## 9. User manual

### Create an account, sign in and sign out

1. Open https://dk9pw0j8in9b.cloudfront.net and choose **Create account**. Use a Gmail
   address (or the grader login at the top of this Readme): university email systems often
   hold our confirmation emails.
2. Enter the 6-digit code from the confirmation email to verify the account.
3. Choose **Sign in** and enter your email and password. No second code is needed.
4. **Sign out** is at the right end of the menu on every page. Signing out clears your
   data from the browser.

### Set up the gateway

The ESP32-S3 gateway needs our firmware and its own encrypted settings image (its AWS
certificate, created with `npm run provision -- gateway` and `provision_gateway.py`;
flashing steps are in `firmware/gateway-esp32s3/README.md`). A board that still cycles red,
green and blue on its RGB LED is running Espressif's factory demo and must be flashed first.

1. Power the gateway from its **COM** (UART) USB port.
2. On a phone, install Espressif's **ESP BLE Provisioning** app and turn on Bluetooth (and
   Location on Android).
3. In the app choose **Provision device**, then **I don't have a QR code**, then the
   gateway's `PROV_…` device. The proof of possession is in
   `secrets/gateway-nvs/<gateway-id>/wifi-prov-pop.txt`.
4. Pick a 2.4 GHz Wi-Fi network that allows devices and enter its password. A phone
   hotspot works; most school guest networks block devices.
5. The gateway joins Wi-Fi and connects to AWS IoT Core. Its serial log (115200 baud) shows
   `wifi: got IP` and then `mqtt: connected`.

To move the gateway to another network, tap **RST** and then right away hold **BOOT** for
about 4 seconds: it clears the saved network and offers `PROV_…` again. (Holding BOOT while
pressing RST starts the ESP32's flashing mode instead.)

### Set up a node

1. Power the node over USB. On its USB console run `autobrew label` to see its node ID and
   pairing passkey. The claim code is created when the node is registered in AWS with
   `npm run provision`, which saves it in `secrets/aws/claim-codes.json`.
2. Sign in to the web app and choose **Add node**. Enter the node ID and claim code.
3. Right after adding it, the app shows **Pair with your gateway**. Enter the passkey, then
   unplug and replug the node within 120 seconds (later, the node's page has **Pair this
   node again**). The gateway must be set up first (above). It pairs with the node and its
   readings appear.

### Watch a fermentation

- The **Dashboard** shows each node's latest readings, mode, LED states and when it last
  reported. A node that hasn't reported recently is marked Stale or Offline.
- Open a node to see its history over 6 hours, 24 hours or 7 days. Recovered readings are
  dashed, missing readings are marked.

### Control a node

- **Automatic**: the node turns its LEDs on and off from its alert rules.
- **Manual**: choose Manual, then turn each LED on or off. Changes show as confirmed only
  after the node reports them.
- **Alert rules**: on the node page choose **Edit rule** to pick the reading, the trigger
  (too high, too low, or outside a range), the limits and the hysteresis.
- **Names and labels**: give the node and each reading and LED a name, for example
  "Wort temperature".
- **No sensor fitted**: if a node only has one of the sensors, tick "No sensor fitted here"
  under the missing reading in **Names and labels** and save. Its "No reading" alert goes
  away. Then, under **Alert rules**, switch off the rule that uses it, so the node's own LED
  doesn't stay on for the missing sensor.

### Ask the assistant

Open **Assistant** and ask about your fermenters, for example "What is the temperature of
each fermenter?". It answers from your stored data only and says so when the data can't
answer the question.

### Try it without hardware (demo)

Open https://dk9pw0j8in9b.cloudfront.net/demo/ (or **Try the demo** on the home page). The
demo is a separate copy of the web app that runs on simulated fermenters in your browser.
It never talks to the real API or to our AWS account, and a yellow bar on every page says
so.

1. Click **Testing Tools (Click to Open)** at the top of the page.
2. Click **Sign in as demo brewer**. The demo account already has two fermenters.
3. Pick a situation, for example **Temperature goes out of range** or **Gateway loses
   internet (offline recovery)**. The panel says what to look for.
4. Use **Before**, **During** and **After** to jump through it, or **+5 min**, **+15 min**
   and **+1 h**.
5. Under **More tools** you can simulate a server problem to see the error messages, and
   read the fake email codes if you create a new account.

Use the links in the app to move around: reloading the page starts the simulation over and
signs you out. Real devices, real data and the real sign-in are only on the main site.

## 10. Building and running

New team member? Run `setup.ps1` (see `docs/quickstart.md`). It checks and installs
everything below. You need Node 24 and Docker Desktop.

```
npm ci
npm test
```

- Web app with simulated data: `npm run dev:web`
- Local backend (Docker): `npm run local:up`, then `npm run local:api`
- Deploy to AWS: `cd cloud` then `npx cdk deploy --all` (needs an AWS login, see
  `docs/deploy.md`)
- Node firmware: build with `west build -b promicro_nrf52840/nrf52840/uf2` in
  `firmware/node-nrf52840`, then copy `zephyr.uf2` to the board's USB drive
- Gateway firmware: `idf.py build` then `idf.py -p COMx flash` in
  `firmware/gateway-esp32s3`
- Device certificates and node registration in AWS: `npm run provision`
- Software bill of materials (CycloneDX): `npm run sbom`

No passwords, keys, or certificates are in this repo. They're generated into a
`secrets/` folder that git ignores, and we run a secret scanner on every commit and on
this archive.

### Repo layout

| Folder                      | What's in it                                                               |
| --------------------------- | -------------------------------------------------------------------------- |
| `firmware/node-nrf52840/`   | Node firmware (Zephyr / nRF Connect SDK 3.4.2), Pro Micro nRF52840 board   |
| `firmware/gateway-esp32s3/` | Gateway firmware (ESP-IDF 5.5.6), ESP32-S3-DevKitC-1                       |
| `firmware/protocol/`        | BLE message format shared by both firmwares                                |
| `shared/`                   | Message and API schemas (zod), used by the cloud, web app and tests        |
| `cloud/`                    | AWS CDK stacks, Lambda handlers, and a local Docker version of the backend |
| `web/`                      | React web app                                                              |
| `tools/`                    | Device provisioning, simulator, dev certificate tool, secret scanner       |
| `docs/`                     | Architecture, API docs, deploy guide, threat model, decisions              |

### More documentation

| What                                          | Where                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| Setting up a computer and day-to-day commands | `docs/quickstart.md`                                                     |
| Architecture and data contracts               | `docs/architecture.md`                                                   |
| API documentation (OpenAPI 3.1)               | `docs/api/openapi.yaml`                                                  |
| AI assistant                                  | `docs/assistant.md`                                                      |
| Deploying to AWS                              | `docs/deploy.md`                                                         |
| Running everything locally                    | `docs/local-dev.md`                                                      |
| Security threat model                         | `docs/security/threat-model.md`                                          |
| Design decisions                              | `docs/decisions/`                                                        |
| Node and gateway firmware                     | `firmware/node-nrf52840/README.md`, `firmware/gateway-esp32s3/README.md` |

## 11. Rubric checklist for graders

Each row of the ECE 513 grading rubric with where it is documented in this Readme and where
it is implemented. Paths are from the repository root; `file:N` is a line number and
`file:N-M` a range.

| Rubric item (pts)                       | Documentation                                                                                                                                                                                                                                                                                       | Code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Why it satisfies the rubric                                                                                                                                                                                                                                         |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sensor nodes and automatic control (3)  | Readme.md:90-137 (2.2 sensor nodes, 2.3 circuits)                                                                                                                                                                                                                                                   | Periodic sampling and automatic control: `firmware/node-nrf52840/src/main.c:402-407`, `firmware/node-nrf52840/src/sensors.c:194`, `firmware/node-nrf52840/src/core/ab_ctrl.c:200`, `firmware/node-nrf52840/src/core/ab_ctrl.c:228-232`;<br>alert rule with hysteresis: `firmware/protocol/autobrew_protocol.h:622`;<br>LEDs: `firmware/node-nrf52840/src/indicators.c:91`;<br>node ID in every frame: `firmware/node-nrf52840/src/main.c:198`;<br>default rules and timing: `firmware/node-nrf52840/Kconfig:28-68`;<br>pins: `firmware/node-nrf52840/boards/promicro_nrf52840_nrf52840_uf2.overlay:6-14`, `:21`, `:25`, `:43`, `:59-60`, `:79`                                                                            | Each node samples its fitted sensors on a fixed period and its own alert rules turn the LEDs on and off from those readings, with no cloud involved: that is the automatic control the rubric asks for.                                                             |
| BLE communication and gateway (3)       | Readme.md:138-174 (2.4 gateway, 2.5 BLE),<br>Readme.md:228-249 (2.9 how a command reaches the correct node)                                                                                                                                                                                         | Node BLE security (LESC, accept list): `firmware/node-nrf52840/src/ble.c:9-21`, `:71`;<br>gateway routes each command only to the verified node: `firmware/gateway-esp32s3/components/router/router.c:302`, `:323`, `:429-439`, `firmware/gateway-esp32s3/main/gw_app.c:234`;<br>node accepts only commands addressed to it: `firmware/node-nrf52840/src/core/ab_cmd_proc.c:125`, `:155-156`;<br>mode change and return to automatic: `firmware/node-nrf52840/src/core/ab_ctrl.c:248`;<br>BLE reconnect with backoff: `firmware/gateway-esp32s3/components/ble_central/ble_central.c:291-295`                                                                                                                             | The gateway receives data from both nodes over a secured BLE link and forwards each command only to the node it names, and a node also refuses commands meant for another node, so a command to one node never changes the other.                                   |
| AWS IoT communication (3)               | Readme.md:175-190 (2.6 AWS services),<br>Readme.md:214-227 (2.8 data path)                                                                                                                                                                                                                          | MQTT 5 over mutual TLS with reconnect backoff: `firmware/gateway-esp32s3/components/mqtt_link/mqtt_link.c:2`, `:36-43`, `:162`;<br>JSON per node: `firmware/gateway-esp32s3/components/router/router.c:681`;<br>one topic per node: `shared/src/topics.ts:38`;<br>IoT policy limited to the gateway's own topics: `cloud/infra/lib/iot-stack.ts:47`, `:78`, `:97`;<br>IoT Rule: `cloud/infra/lib/iot-stack.ts:157`                                                                                                                                                                                                                                                                                                        | The gateway sends telemetry and receives commands through AWS IoT Core using MQTT over TLS, with a separate, identifiable topic for each node.                                                                                                                      |
| Cloud backend and APIs (3)              | Readme.md:191-213 (2.7 APIs),<br>Readme.md:214-249;<br>every endpoint with parameters and responses: `docs/api/openapi.yaml:33-518`                                                                                                                                                                 | Ingest with node-to-gateway check: `cloud/lambdas/core/ingest.ts:240`, `:295-298`;<br>records keyed by node: `shared/src/storage.ts:10-11`, `:47-48`;<br>API entry and auth: `cloud/lambdas/core/router.ts:106`;<br>command endpoint validates node and command, then publishes to that node's topic: `cloud/lambdas/core/commands.ts:49`, `:85`, `:92-95`, `:106-114`, `:144-149`                                                                                                                                                                                                                                                                                                                                        | An IoT Rule and Lambda store every reading in DynamoDB under the node it came from, API Gateway and Lambda serve that data, and the command endpoint validates the node and command before publishing; every endpoint is documented in the OpenAPI file.            |
| Accounts and device registration (2)    | Readme.md:250-263 (2.10),<br>Readme.md:732-774 (create account, sign in, sign out, set up the gateway, add a node)                                                                                                                                                                                  | Cognito sign-up with email verification: `cloud/infra/lib/auth-stack.ts:32-47`;<br>protected routes return 401 and check ownership: `cloud/lambdas/core/router.ts:130-134`, `:156`;<br>API Gateway's own errors: `cloud/infra/lib/api-stack.ts:67`;<br>adding a node with its claim code: `cloud/lambdas/core/handlers.ts:81-93`, `cloud/lambdas/core/claim-code.ts:38`, `:48`, `:61`;<br>pages: `web/src/pages/auth/RegisterPage.tsx:14`, `web/src/pages/auth/LoginPage.tsx:21`, `web/src/pages/auth/ConfirmPage.tsx:12`, sign out `web/src/components/Layout.tsx:89`, sign-in required `web/src/App.tsx:56`                                                                                                             | Users can create an account, log in, log out and add their nodes, and the API itself refuses every protected request without a valid sign-in and ownership of the node.                                                                                             |
| Dashboard and device controls (3)       | Readme.md:264-293 (2.11),<br>Readme.md:775-795 (user manual),<br>screenshots Readme.md:501-523                                                                                                                                                                                                      | One card per node with readings, mode, indicators and last update: `web/src/pages/DashboardPage.tsx:7`, `web/src/components/node/NodeCard.tsx:15-75`;<br>automatic/manual and indicator controls that show only the node-reported state: `web/src/components/node/ControlPanel.tsx:33`, `:76`, `:112`, `web/src/commands/useCommandRunner.ts:68`;<br>automatic control settings: `web/src/components/node/RulesPanel.tsx:41`;<br>clear errors with retry: `web/src/api/describeError.ts:18`, `web/src/components/ui.tsx:39`;<br>readings with no sensor fitted can be hidden: `web/src/domain/nodeView.ts:145`, `web/src/pages/NodeDetailPage.tsx:369`;<br>tests: `web/e2e/dashboard.spec.ts:32`, `:72`                   | Each node is shown separately with its readings, mode, outputs and last update; users can switch automatic and manual mode, set outputs and change alert settings; the app only shows the state the node reports back, and explains failures clearly.               |
| Project pages and responsive design (1) | Readme.md:46-60 (pages),<br>Readme.md:613-629 (team)                                                                                                                                                                                                                                                | Home: application, hardware, videos, how it connects, team: `web/src/pages/HomePage.tsx:94`, `:155`, `:180`, `:187`, `:199`;<br>Team: `web/src/pages/TeamPage.tsx:6`, `web/src/content/team.ts:37`;<br>References: `web/src/pages/ReferencesPage.tsx:5`, `web/src/content/references.ts`;<br>Architecture: `web/src/pages/ArchitecturePage.tsx:9`;<br>responsive layout: `web/src/styles/global.css:243`, `:333`, `:354`;<br>checked at 375, 768 and 1280 px with axe: `web/e2e/pages.spec.ts:14`                                                                                                                                                                                                                         | The site has the project, team and references pages with navigation, the home page covers the application, sensors, automatic behavior, connections and each member's contribution, and every page is tested at phone, tablet and desktop widths.                   |
| Repository, README and code quality (3) | Readme.md:356-469 (file descriptions),<br>Readme.md:821-872 (building, running, repo layout);<br>API: `docs/api/openapi.yaml`                                                                                                                                                                       | Commented device control and command routing, for example: `firmware/node-nrf52840/src/core/ab_ctrl.c:228-232`, `firmware/node-nrf52840/src/core/ab_cmd_proc.c:120-125`, `firmware/gateway-esp32s3/components/router/include/router.h:4`, `firmware/gateway-esp32s3/components/router/router.c:302-439`, `cloud/lambdas/core/commands.ts:1-22`                                                                                                                                                                                                                                                                                                                                                                            | The repo holds all our source code, this Readme gives setup and API instructions, and device control and command routing carry meaningful comments.                                                                                                                 |
| Pitch video (2)                         | Readme.md:13                                                                                                                                                                                                                                                                                        | Also on the home page: `web/src/pages/HomePage.tsx:14`, `:20-21`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The pitch video is under five minutes and publicly linked here and on the home page.                                                                                                                                                                                |
| Demonstration video (2)                 | Readme.md:14                                                                                                                                                                                                                                                                                        |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | The demonstration video will be linked here (Readme.md:14) once it is recorded.                                                                                                                                                                                     |
| Project documentation (5)               | Implementation Readme.md:73-355;<br>file descriptions Readme.md:356-469;<br>results Readme.md:470-548;<br>lessons Readme.md:549-569;<br>challenges Readme.md:570-612;<br>contributions Readme.md:613-629;<br>references, tutorials and AI tools Readme.md:630-729;<br>user manual Readme.md:730-820 |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | This Readme contains every section of the five-point documentation rubric.                                                                                                                                                                                          |
| HTTPS (2)                               | Readme.md:294-306 (2.12),<br>live check Readme.md:524-538                                                                                                                                                                                                                                           | HTTP redirected to HTTPS: `cloud/infra/lib/web-stack.ts:300`, `:311`;<br>TLS policy and HSTS: `cloud/infra/lib/http-security.ts:27`, `:88`;<br>API requires TLS 1.2+: `cloud/infra/lib/api-stack.ts:256`;<br>gateway uses `mqtts://` only: `firmware/gateway-esp32s3/components/mqtt_link/mqtt_link.c:162`                                                                                                                                                                                                                                                                                                                                                                                                                | The deployed web app and API are only reachable over HTTPS (plain HTTP is redirected), so sign-ins, device data and commands never travel over plain HTTP.                                                                                                          |
| Offline data recovery (3)               | Readme.md:307-327 (2.13)                                                                                                                                                                                                                                                                            | Readings buffered in flash while offline, each with the node's frame and receive time: `firmware/gateway-esp32s3/main/gw_app.c:338`, `:158-176`, `firmware/gateway-esp32s3/components/offline_store/include/ostore.h:8-16`, `firmware/gateway-esp32s3/components/offline_store/ostore.c:155`;<br>upload with original timestamps after reconnecting: `firmware/gateway-esp32s3/main/gw_app.c:486`, `firmware/gateway-esp32s3/components/offline_store/backfill.c:54`, `:126`;<br>stored as separate history records that never overwrite the latest status: `cloud/lambdas/core/ingest.ts:324-328`, `shared/src/storage.ts:105`;<br>shown as recovered on the chart: `web/src/components/node/HistoryChart.tsx:5`, `:109` | During an outage the gateway keeps every reading in flash with its node ID and receive time, uploads them with their original timestamps when the connection returns, and the cloud stores them as separate history records that don't overwrite the latest status. |
| AI device assistant (+5 extra credit)   | Readme.md:328-355 (2.14),<br>Readme.md:796-801 (user manual),<br>model and AI use Readme.md:689-729                                                                                                                                                                                                 | Reads the user's own nodes' readings and states before calling the model: `cloud/lambdas/core/assistant-context.ts:353`, `cloud/lambdas/core/assistant.ts:83`;<br>device data treated as untrusted, unsupported questions answered "The data doesn't support that.": `cloud/lambdas/core/assistant-prompt.ts:40`, `:106`;<br>read-only (no tools, no command permissions): `cloud/lambdas/adapters/llm/openai-compatible.ts:12`, `cloud/infra/lib/api-stack.ts:183-190`;<br>model: `cloud/cdk.json:16-18`                                                                                                                                                                                                                 | The assistant retrieves real readings and states before asking the LLM, answers name the device and values used, it says so when the data can't answer, it is read-only, and the docs name the model and explain how the data is supplied.                          |

## License

Copyright 2026 Will Bender, Cayden Hearne and Daniel Hoffmeister. All rights reserved. The
code is public so it can be reviewed for ECE 513. It may not be copied, modified or used
without our permission.

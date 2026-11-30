# Demo checklist — milestone video (≤ 5 minutes)

Shows every milestone requirement once, in the order the data flows. Never show the
contents of `secrets/`, a passkey, a claim code, a password or an AWS account ID on
screen; blur or skip them.

## Before recording

- [ ] `aws login --profile autobrew-dev` (session valid for the whole recording).
- [ ] Node flashed with the hardware build, DS18B20 wired, on USB power; gateway flashed,
      provisioned for AWS IoT Core, on Wi-Fi.
- [ ] Account created and the node claimed (**Add a node** with its claim code) and paired:
      on the node's page start pairing with the passkey from `autobrew label`, then
      power-cycle the node within 120 s. Pairing needs a claimed node, so it happens before
      recording; confirm readings are arriving.
- [ ] A fresh browser window (no saved logins) at the live site.
- [ ] A cup of warm water (or a hand) to push the probe out of range.
- [ ] AWS console tabs open: IoT Core → MQTT test client (subscribe to
      `autobrew/v1/gw/+/node/+/telemetry`), DynamoDB → table `AutoBrew` → Explore items.
- [ ] Gateway serial monitor visible (`idf.py -p COMx monitor`), font large.

## Script

| Time      | Show                                                                         | Say                                                                                                        |
| --------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 0:00–0:30 | The hardware on the desk; point at node, probe, gateway                      | What AutoBrew is; one node with a DS18B20, one ESP32-S3 gateway.                                           |
| 0:30–1:15 | Web app: the **Create account** form and its rules, then **Sign in**         | Accounts are Cognito (email confirmation, SRP sign-in); HTTPS only (padlock).                              |
| 1:15–1:45 | The dashboard listing the registered node; open **Add a node** (no code)     | A node is registered with its one-time claim code, so nobody can claim it by guessing its ID.              |
| 1:45–2:30 | The node's LED; warm the probe → LED turns on; cool → off                    | The node reads the probe every 10 s and its alert rule (18–22 °C, with hysteresis) drives the LED locally. |
| 2:30–3:15 | Gateway serial log: BLE link up, MQTT publishes                              | Node → encrypted BLE → gateway → MQTT over mutual TLS to AWS IoT Core.                                     |
| 3:15–3:45 | IoT Core MQTT test client receiving telemetry                                | Messages arrive on the node's own topic.                                                                   |
| 3:45–4:20 | DynamoDB: `NODE#<id>` → `LATEST` and `TS#…` items                            | Each reading is validated by the ingest Lambda and stored with its node ID and timestamp.                  |
| 4:20–5:00 | Web dashboard: the node's live reading and history chart, matching the probe | The web app reads the stored data through the authenticated API.                                           |

## After recording

- [ ] Watch it once: no secret, code, passkey or account ID visible.
- [ ] Upload, put the link in `README.md` ("Milestone video"), commit.
- [ ] `npm run package:submission` → upload `submission/AutoBrew.zip` to D2L.

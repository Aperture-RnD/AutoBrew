# AutoBrew

AutoBrew is a fermentation monitor for homebrewers making ale, beer, and mead. Small
wireless sensor nodes sit on each fermenter, a gateway sends their readings to AWS, and a
web app shows everything live. It only monitors. It never heats, cools, or pumps anything,
its outputs are indicator LEDs.

This is our ECE 513 final project ("Make It Smart: Sense, Connect, Control").

- Web app: https://dk9pw0j8in9b.cloudfront.net
- Source code: https://github.com/Aperture-RnD/AutoBrew
- Pitch video: https://youtu.be/VkSPOg-xUQE
- Demo video: (link, to be added)
- Milestone video: (link)
- Demo login: (a grader account with recent data will be listed here)

## Try it without hardware

The demo at https://dk9pw0j8in9b.cloudfront.net/demo/ runs the whole web app on simulated
fermenters, so you can test it without our sensor nodes. Open **Testing Tools (Click to
Open)** at the top, click **Sign in as demo brewer**, then pick a situation such as a
temperature alert, an unplugged sensor or a gateway outage with offline recovery. Each one
says what to look for and has Before, During and After buttons. The demo never touches the
real API or our AWS data. Steps are in section 9 of `docs/final-report.md`.

## Team

| Part                  | Will Bender | Cayden Hearne | Daniel Hoffmeister |
| --------------------- | ----------- | ------------- | ------------------ |
| Hardware              | 15%         | 15%           | 70%                |
| Firmware              | 50%         | 0%            | 50%                |
| AWS and cloud backend | 80%         | 10%           | 10%                |
| Web page and web app  | 80%         | 10%           | 10%                |
| Documentation         | 33⅓%        | 33⅓%          | 33⅓%               |
| Demo videos           | 33⅓%        | 33⅓%          | 33⅓%               |

Will led the system architecture, the AWS backend and the web app. Daniel led the
hardware and split the firmware with Will. Cayden worked on the electronics and mechanical
side. All three of us shared the documentation and videos.

## How it works

1. An nRF52840 node reads its sensors every few seconds and checks its alert rule. If a
   reading leaves its range (18 to 22 C for brew temperature by default), the node turns
   its LED on by itself, even with no internet.
2. The node sends its readings over Bluetooth LE to the ESP32-S3 gateway. The link is
   bonded with a passkey (LESC) and encrypted.
3. The gateway publishes JSON to AWS IoT Core over MQTT with mutual TLS. Each gateway has
   its own certificate and can only use its own topics.
4. An IoT Rule sends each message to a Lambda that validates it and stores it in DynamoDB.
   Every record has the node ID and timestamp.
5. The web app (React, served from S3 + CloudFront over HTTPS) signs users in with Cognito
   and reads data through API Gateway. The API checks the sign-in token and that the user
   owns the node on every request.
6. Commands (auto/manual mode, LED on/off) go back the same way and only reach the node
   they're addressed to. The app shows the state the node reports back, not what we assume.

If the gateway loses Wi-Fi it keeps readings in flash and uploads them later with their
original timestamps. Recovered readings are stored as their own history records and show
as a dashed line in the history chart.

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

## AI assistant

The Assistant page answers questions about your own nodes, like "What is the temperature
of each fermenter?". Before it asks the language model anything, the backend reads your
nodes' latest readings, modes, LED states, alert rules and the last 24 hours of history
from DynamoDB, and puts that data in the prompt. The answer names the node and the values
it used, and if the data can't answer the question it says so. It is read-only: it can't
change anything, commands still go through the normal controls.

- LLM: GPT 6 Luna (`gpt-6-luna`) from OpenAI, at its lowest thinking setting
- Any provider with an OpenAI-compatible API works. The model is set in the CDK config and
  the API key is kept in AWS Secrets Manager.
- Details and safety checks: `docs/assistant.md`

## Status

Working end to end on real hardware for the milestone: account sign-up and login, adding a
node with its claim code, node to gateway over BLE, gateway to IoT Core, readings stored in
DynamoDB and shown live in the web app, and mode/LED commands from the web app.

For the milestone demo the node read the nRF52840's on-chip temperature sensor
(`firmware/node-nrf52840/overlay-demo.conf`) because the DS18B20 probe on the breadboard
had a contact problem. The SHT30 wasn't connected yet, so its readings showed as a sensor
fault on the dashboard, which is the intended behavior for a missing sensor. The AI
assistant is deployed in AWS with GPT 6 Luna.

## Documentation

| What                                                                                          | Where                                                                    |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Setting up a computer and day-to-day commands                                                 | `docs/quickstart.md`                                                     |
| Final report (implementation, files, results, lessons, challenges, contributions, references) | `docs/final-report.md`                                                   |
| Architecture and data contracts                                                               | `docs/architecture.md`                                                   |
| API documentation (OpenAPI 3.1)                                                               | `docs/api/openapi.yaml`                                                  |
| AI assistant                                                                                  | `docs/assistant.md`                                                      |
| Deploying to AWS                                                                              | `docs/deploy.md`                                                         |
| Running everything locally                                                                    | `docs/local-dev.md`                                                      |
| Security threat model                                                                         | `docs/security/threat-model.md`                                          |
| Design decisions                                                                              | `docs/decisions/`                                                        |
| Node and gateway firmware                                                                     | `firmware/node-nrf52840/README.md`, `firmware/gateway-esp32s3/README.md` |

## Repo layout

| Folder                      | What's in it                                                               |
| --------------------------- | -------------------------------------------------------------------------- |
| `firmware/node-nrf52840/`   | Node firmware (Zephyr / nRF Connect SDK 3.4.2), Pro Micro nRF52840 board   |
| `firmware/gateway-esp32s3/` | Gateway firmware (ESP-IDF 5.5.6), ESP32-S3-DevKitC-1                       |
| `firmware/protocol/`        | BLE message format shared by both firmwares                                |
| `shared/`                   | Message and API schemas (zod), used by the cloud, web app and tests        |
| `cloud/`                    | AWS CDK stacks, Lambda handlers, and a local Docker version of the backend |
| `web/`                      | React web app                                                              |
| `tools/`                    | Device provisioning, simulator, dev certificate tool, secret scanner       |
| `docs/`                     | Report, architecture, API docs, deploy guide, threat model, decisions      |

## Building and running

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

## Tools and references

AI tools: Claude Opus 5.5 with Claude Code for programming help and documentation
lookups, Gemini Neon for research and for double-checking answers, and ChatGPT Astra 6.2
for early research and architecture review. The assistant in the app uses GPT 6 Luna.
More detail is in section 8 of `docs/final-report.md`. The full list of libraries
and services is on the References page of the web app and in `docs/final-report.md`.

## License

Copyright 2026 Will Bender, Cayden Hearne and Daniel Hoffmeister. All rights reserved. The
code is public so it can be reviewed for ECE 513. It may not be copied, modified or used
without our permission.

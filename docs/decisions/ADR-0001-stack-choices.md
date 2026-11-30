# ADR-0001: Technology stack

- **Status:** Accepted (2026-10-22)
- **Deciders:** AutoBrew team (recorded by phase 2B)

## Context
ECE 513 mandates an nRF52840 node, an ESP32-S3 gateway, AWS IoT Core over MQTT/TLS,
DynamoDB, Lambda and API Gateway, and a responsive web app. The product is also meant for
commercial launch, so the stack must support secure boot/updates, least privilege,
reproducible builds, and a small team shipping by Dec 14.

## Decision
| Layer | Choice | Why |
|---|---|---|
| Node firmware | **nRF Connect SDK (Zephyr)** | Vendor-supported BLE 5 controller + host with LE Secure Connections, MCUboot signed images, settings/NVS, watchdog, ztest; Nordic's long-term path (nRF5 SDK is in maintenance). |
| Gateway firmware | **ESP-IDF v5.x LTS** (NimBLE + esp-mqtt + mbedTLS) | First-party, supports Secure Boot v2, flash + NVS encryption, DS peripheral for the TLS key, `wifi_provisioning` security2; Arduino lacks these controls. |
| Cloud IaC | **AWS CDK (TypeScript)** + cdk-nag | Same language as backend/web; typed constructs; AwsSolutions checks in CI. |
| Identity | **Amazon Cognito** user pools (SRP, optional TOTP MFA) | Managed, satisfies register/login/logout, native API Gateway authorizer; no password handling in our code. |
| Backend | TypeScript Lambdas, hexagonal (core + AWS/local adapters) | Same handlers run locally and in AWS; shared zod contracts. |
| Web | **React + Vite + TypeScript**, served from S3 + CloudFront | Mainstream, CSP-friendly static build, large accessible-component ecosystem. |
| Contracts | zod 4 in `shared/` → TS types, JSON Schema 2020-12, OpenAPI 3.1 | One source of truth for validation and docs. |

## Alternatives considered
- Zephyr upstream without NCS: loses Nordic's qualified controller and tooling.
- ESP-IDF with Bluedroid: larger footprint; NimBLE is sufficient for 2 centrals.
- Terraform / SAM: fine, but CDK keeps one language and enables cdk-nag.
- Auth0 / custom auth: extra vendor or security liability; Cognito is native to API Gateway.
- Next.js: SSR not needed; a static SPA is simpler to secure with a strict CSP.

## Consequences
- Developers need two firmware toolchains (west/NCS and idf.py); documented per phase.
- Cognito SRP access tokens carry no custom OAuth scopes, so authorization is identity
  (`sub`) + ownership checks, not scopes (see OpenAPI security scheme).
- All TS packages pin exact versions; firmware toolchains are pinned by version.

# Architecture Decision Records

| ADR | Title | Status |
|---|---|---|
| [0001](ADR-0001-stack-choices.md) | Technology stack (NCS, ESP-IDF, CDK TS, Cognito, React) | Accepted |
| [0002](ADR-0002-on-air-encoding.md) | BLE on-air encoding: packed little-endian binary frames (rev. 2: 0.0001 resolution) | Accepted |
| [0003](ADR-0003-dynamodb-single-table.md) | DynamoDB single-table design | Accepted |
| [0004](ADR-0004-sensor-agnostic-channel-model.md) | Sensor-agnostic channel/output model (amended by 0007) | Accepted |
| [0005](ADR-0005-llm-provider-adapter.md) | LLM provider adapter (vendor-agnostic, read-only assistant; note 2026-11-30) | Accepted |
| [0006](ADR-0006-ble-pairing-and-link-security.md) | BLE pairing and link security (rev. 2: pairing from the web app) | Accepted |
| [0007](ADR-0007-monitor-only-scope.md) | Monitor-only scope: indicator outputs and alert rules | Accepted |
| [0008](ADR-0008-local-emulator-deviations.md) | Accepted deviations of the local stack from AWS (auth flow, broker limits) | Accepted |
| [0009](ADR-0009-mfa-deferred.md) | MFA off for the course release, flag-ready for commercial | Accepted |
| [0010](ADR-0010-gateway-connectivity-status.md) | Gateway connectivity status storage (lifecycle events + outage history) | Accepted |
| [0011](ADR-0011-local-https-parity.md) | Local HTTPS mirrors production HTTPS | Accepted |
| [0012](ADR-0012-api-rate-limit-counters.md) | Per-user and per-node API rate limits in the single table | Proposed |
| [0013](ADR-0013-course-release-aws-account.md) | Course-release AWS account: us-east-2, no CloudFront WAF, `aws login` | Accepted |
| [0014](ADR-0014-public-demo.md) | Public demo with simulated data at `/demo/` | Accepted |

New ADRs: copy the structure (Status · Context · Decision · Alternatives · Consequences),
number sequentially, never rewrite an accepted ADR — supersede it with a new one.

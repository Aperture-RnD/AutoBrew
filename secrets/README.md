# secrets/ — local-only credential store

Everything in this folder **except this README** is git-ignored. It is the
**only** place on disk where AutoBrew development credentials may live.

| What | Example path | Produced by |
|---|---|---|
| Local dev CA + Mosquitto server cert | `secrets/devca/` | `tools/devca/` (phase 2C) |
| Gateway mTLS cert/key (local + AWS IoT) | `secrets/devices/<gatewayId>/` | `tools/devca/`, `tools/provision/` |
| Wi-Fi credentials for dev flashing | `secrets/wifi.nvs.csv` | manual, flashed to encrypted NVS |
| Local `.env` values for dev servers | `secrets/local.env` | manual / seed script |

Rules:
- Never copy files out of here into tracked paths, build configs (`sdkconfig`,
  `prj.conf`), `VITE_*` variables, or Lambda environment variables.
- Production secrets live in **AWS Secrets Manager / SSM**, never on disk.
- Claude Code is denied Read access to this folder (`.claude/settings.json`).
- If a secret is ever committed: **rotate it first**, then purge history.

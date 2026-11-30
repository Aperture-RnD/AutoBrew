# Quickstart

How to get a Windows computer ready for AutoBrew and what to run day to day. For the
details behind each step see `docs/local-dev.md` (local backend), `docs/deploy.md` (AWS)
and the firmware READMEs.

## 1. Get the code

```
git clone https://github.com/Aperture-RnD/AutoBrew.git
cd AutoBrew
```

## 2. Run the setup script

Open PowerShell in the `AutoBrew` folder and run:

```
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

It checks Git, Node.js 24+, OpenSSL and Docker Desktop, installs what it can with winget,
installs the npm packages, sets up the git hooks and makes the local dev certificates. At
the end it lists anything you still have to do by hand. Run it again any time, it skips
what's already done.

Add switches for the parts you work on:

| Switch | Adds | Who needs it |
|---|---|---|
| `-Firmware` | nRF Connect SDK v3.4.2, ESP-IDF v5.5.6, gcc for host tests (about 10 GB) | node or gateway firmware |
| `-Cloud` | AWS CLI v2 | deploying to AWS |
| `-Browsers` | Playwright browser for the web end-to-end tests | web app |
| `-CheckOnly` | nothing, just reports what's missing | anyone |

Example: `powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Firmware -Browsers`

## 3. One-time manual steps

- **Docker Desktop**: install it (WSL2 backend) if the script says it's missing, reboot if
  asked, and start it before using the local backend.
- **Local HTTPS certificate**: the script prints a `certutil -user -addstore Root ...`
  command. Run it once so your browser trusts https://localhost. That certificate only
  works for localhost. Undo with `certutil -user -delstore Root "AutoBrew Local HTTPS CA"`.
- **AWS** (only if you deploy): ask Will for access to the AWS project, then
  `aws configure set region us-east-2 --profile autobrew-dev` and
  `aws login --profile autobrew-dev`.

## 4. Day to day

| What | Command |
|---|---|
| Web app with simulated data (no backend needed) | `npm run dev:web` |
| Start the local backend (Docker) | `npm run local:up` then `npm run local:api` |
| Web app against the local backend | `npm run dev:web:local` |
| Simulated gateway sending data locally | `npm run local:sim` |
| Stop the local backend | `npm run local:down` |
| All unit tests | `npm test` |
| Web end-to-end tests | `npm run test:e2e` |
| Lint and type checks | `npm run lint` and `npm run typecheck` |
| Gateway firmware host tests | `npm run test:gateway` |
| Node firmware host tests | `npm run test:node-fw` |
| Secret scan | `npm run scan:secrets` |

## 5. Firmware

**Sensor node (Pro Micro nRF52840).** Build:

```
cd C:\ncs\v3.4.2
nrfutil sdk-manager toolchain launch --ncs-version v3.4.2 -- west build -b promicro_nrf52840/nrf52840/uf2 --no-sysbuild -d <repo>\firmware\node-nrf52840\build <repo>\firmware\node-nrf52840
```

Add `-- -DEXTRA_CONF_FILE=overlay-demo.conf` to use the on-chip temperature sensor when no
DS18B20 is connected. To flash, put the board in bootloader mode and copy
`build\zephyr\zephyr.uf2` onto the USB drive that appears:

- A board running our firmware: open its COM port at 1200 baud and close it, for example
  `$p = New-Object System.IO.Ports.SerialPort 'COM7',1200; $p.Open(); $p.Close()`.
- A new board: short RST to GND twice quickly.

**Gateway (ESP32-S3-DevKitC-1).** Open the ESP-IDF PowerShell shortcut that the installer put on the desktop, then:

```
cd <repo>\firmware\gateway-esp32s3
idf.py build
idf.py -p COMx flash monitor
```

Each gateway also needs its own certificate and Wi-Fi setup. Those are made per device and
never go in git, so ask Will to provision a gateway (`firmware/gateway-esp32s3/README.md`).

## 6. Rules

- Never commit passwords, keys, certificates or Wi-Fi details. Everything secret lives in
  the git-ignored `secrets\` folder. The git hooks run a secret scan on every commit.
- Commit messages use Conventional Commits, for example `fix(web): ...` or
  `feat(gateway): ...`. The commit hook checks this.
- Don't deploy to AWS or flash shared hardware without checking with the team first.

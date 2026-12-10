# @autobrew/web

React + Vite + TypeScript SPA for AutoBrew (phase 2E). Until the backend exists it runs on
simulated devices (`@autobrew/simulator`) through MSW, with a dev-only mock identity provider.

## Run

```bash
npm ci                 # at the repo root
npm run dev:web        # builds shared + simulator, then serves http://localhost:5173
```

- **HTTPS:** if `secrets/devca/localhost.crt` and `secrets/devca/localhost.key` exist (created by
  phase 2C's dev CA), the dev server serves `https://localhost:5173`. Override the paths with
  `AUTOBREW_DEV_TLS_CERT` / `AUTOBREW_DEV_TLS_KEY`. Without them it serves plain HTTP bound to
  `localhost` only.
- **Dev tools panel** (bottom right, dev/e2e builds only): sign in as the demo brewer, switch
  simulator scenarios, jump along the timeline, inject API faults, read the mock inbox and
  authenticator codes, and see the fake claim codes/passkeys of the simulated nodes.
- **Deep links:** `?scenario=<name>&at=<40m|6h>&fault=<none|unavailable|offline|malformed>`.
- **Against a real/local backend:** point `AUTOBREW_WEB_CONFIG` at a config file with
  `{"apiBaseUrl": "...", "auth": {"provider": "cognito", "region": "...", "userPoolId": "...",
"userPoolClientId": "...", "userPoolEndpoint": "<cognito-local URL, optional>"}}`.

## Runtime config

`/config.json` is fetched at startup and validated strictly (`src/config/runtimeConfig.ts`). It
holds public identifiers only, never secrets; nothing is read from `VITE_*`. Production builds
reject mock auth, mock data, relative or non-HTTPS API URLs. Deployment (phase 2D/3) must
publish `config.json` next to `index.html`.

## Builds

| Command                     | Output               | Dev tools                                                   |
| --------------------------- | -------------------- | ----------------------------------------------------------- |
| `npm run build -w web`      | `dist/` (production) | compiled out (`__AUTOBREW_DEV_TOOLS__ = false`)             |
| `npm run build:e2e -w web`  | `dist-e2e/`          | included; served by `preview:e2e` under the strict CSP      |
| `npm run build:demo -w web` | `dist-demo/`         | included; the public demo at `/demo/` (simulated data only) |

The CSP and security headers live in `csp.ts`. The production CloudFront policy should send
`contentSecurityPolicy({ connectSrc: [<API origin>, "https://cognito-idp.<region>.amazonaws.com"], trustedTypes: [], upgradeInsecureRequests: true })` plus `securityHeaders()`.

## Seams

- **Auth** (`src/auth/types.ts`): `AuthService`, implemented by `cognitoAuth.ts` (Amplify Auth v6,
  SRP, TOTP, tokens in an in-memory store) and `src/mocks/auth/mockAuth.ts` (dev only).
- **Data** (`src/mocks/`): the only place mock data exists. `control.ts` wraps
  `createMockApi()` from `@autobrew/simulator` (one instance per mock user, manual clock pinned
  to wall time) and adds auth and HTTP faults; `api/handlers.ts` is the single MSW catch-all.
  The app itself only knows the REST API (`src/api/`), validated with `@autobrew/shared`.

## Test

```bash
npm test -w web          # Vitest: units + scenario suite over simulator scenarios (MSW node)
npm run test:e2e         # Playwright at 375/768/1280 px with axe (WCAG 2.1 AA), against dist-e2e
npx playwright install chromium   # once
```

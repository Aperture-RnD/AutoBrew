# ADR-0014: Public demo with simulated data at /demo/

- **Status:** Accepted (2026-12-10)
- **Relates to:** ADR-0011 (HTTPS parity and the shared security headers), ADR-0013

## Context
Graders and new testers need to try every feature (alerts, sensor faults, gateway outage
and offline recovery, manual control, refused and timed-out commands, error messages)
without our hardware. The simulator scenarios already drive the web app in the e2e build,
but that build only runs on a developer machine. Putting the dev tools into the real site
would add a sign-in that skips Cognito and mix fake data with real data.

## Decision
1. Build the demo as a **separate bundle** (`vite build --mode demo`, `web/dist-demo/`)
   with base path `/demo/`. The production bundle is unchanged: dev tools stay compiled
   out of it, and its `config.json` still only accepts Cognito.
2. The demo's `config.json` points the API at `/demo/api/v1` (answered only by the mock
   service worker in the page) and uses the mock sign-in. The worker's scope is `/demo/`,
   so it can never intercept the real app.
3. CloudFront serves `/demo/*` from the same bucket with its **own** response headers
   policy: production's headers with the `demo` CSP profile, which drops the Cognito
   origin (`connect-src 'self'`) and allows the `default` Trusted Types policy that admits
   only the mock worker URL. A separate CloudFront Function serves `/demo/index.html` for
   the demo's client-side routes; `/demo` redirects to `/demo/`.
4. Every demo page shows a "Demo mode: simulated data" banner with a link to the real
   site. The Testing Tools panel ("Click to Open" / "Click to Hide") guides a first-time
   tester: sign in, pick a situation, jump before / during / after.

## Alternatives
- **Dev tools inside the real site**: rejected (a sign-in that skips Cognito on the live
  site; fake and real data side by side).
- **A separate CloudFront distribution or bucket**: cleaner isolation but more resources
  to run until Dec 18; the separate bundle, path, worker scope and CSP already keep the
  demo apart.
- **Only document the local e2e build**: a grader would have to install Node and build it.

## Consequences
- The demo is public and needs no account. It holds no real data and can reach no API, so
  the worst case is someone viewing simulated fermenters.
- `npm run build:web` now builds both bundles; the web stack publishes the demo when
  `web/dist-demo/` exists. The main deployment excludes `demo/*` from its prune.
- Demo state lives in memory: reloading the page restarts the simulation and signs out.

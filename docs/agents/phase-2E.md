# Phase 2E — Web application

**Status:** implemented against MSW + `@autobrew/simulator` (2026-10-27); pending wiring to the
phase 2C/2D local API + cognito-local (real Cognito path built, not yet exercised end to end).

## Goal
A polished, responsive, accessible React SPA that brewers can trust: clear device state,
honest feedback, and secure handling of sessions.

## Must read
`CLAUDE.md` · `docs/api/openapi.yaml` · `shared/` · `docs/local-dev.md` · requirements PDF
§6, §9, §11, §12.

## Owned paths
`web/`

## Tasks
1. Vite + React + TypeScript strict, React Router, TanStack Query, ESLint + Prettier,
   Vitest + Testing Library, Playwright. Typed API client generated from / checked against
   OpenAPI + `shared/` schemas (validate responses at runtime).
2. Auth (Amplify Auth v6 or `amazon-cognito-identity-js`, SRP): register → confirm →
   login (optional TOTP MFA) → logout; tokens **in memory only** with silent refresh;
   route guards. Config (pool ID, client ID, API URL) is **public, non-secret** and loaded
   from `/config.json` at runtime — never secrets in `VITE_*`.
3. Pages: Home (application, sensors/outputs, what it controls automatically),
   Architecture (diagram of nodes → gateway → AWS → web), Team (each member + contributions),
   References (all libraries/APIs/tools incl. AI tools, with links), Dashboard (one card per
   node: latest channels, mode, output state, last update, stale indicator), Node detail
   (history chart incl. backfilled points visually distinguished, auto-rule settings,
   auto/manual toggle, commands), Claim node, Account.
4. Command UX: send → "pending" → show **device-reported** state from ack, or a clear
   timeout/error with retry; never optimistic state for actuators.
5. Errors & empty states: offline API, expired session, node offline/stale, validation errors.
6. Security: strict CSP-compatible build (no inline scripts/styles, no `eval`), escape all
   data (no `dangerouslySetInnerHTML`), dependency minimalism, Trusted Types-ready.
7. Responsive mobile-first; WCAG 2.1 AA (contrast, focus, labels, keyboard, reduced motion).
8. Dev: MSW mocks until 2D is ready; then HTTPS dev server with `secrets/devca/` cert
   against the local API + cognito-local. **No hardware exists yet**, so the mock layer is
   driven by `@autobrew/simulator` scenarios (phase 2B.1): a dev-only scenario picker
   (excluded from production builds) lets you switch the app between scenarios live. Mock
   auth must keep the same flows/contracts as Cognito (no real credentials).
9. **Scenario test suite:** Vitest + Playwright tests that run the app against simulator
   scenarios and assert the UI is honest about device conditions: sensor disconnect shows a
   fault/"no reading" state (never a stale value presented as current) and recovers on
   reconnect; node offline → stale indicator with last-seen time; gateway outage → backfilled
   points appear in history marked as recovered; out-of-range → alert; command ack shows
   reported state, reject shows the reason, timeout shows a clear error with retry;
   malformed/spoofed API data fails safely (validation error UI, nothing rendered unescaped).
10. **Monitor-only (ADR-0007):** outputs are indicators (LEDs/buzzer); copy and controls must
   not suggest AutoBrew heats or cools anything. Include a UI-initiated pairing flow
   (ADR-0006 rev.) once the contract exists.

## Definition of done / Verification
- `npm test -w web`, `npm run lint -w web`, `npm run build -w web` pass; `npm run
  scan:artifacts` finds no secrets in `web/dist`.
- Playwright: register/login/logout, claim node, per-node dashboard, mode switch, command
  shows acked state, error state on API failure — at 375px, 768px, 1280px widths.
- axe-core checks pass on every page.

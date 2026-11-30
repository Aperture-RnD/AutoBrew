# Phase 5 — Hardening, documentation & submission (done by Dec 12)

**Status:** 5A in review (final documentation in `docs/final-report.md`, dashboard polish,
security backlog). Still open: videos, demo login, LLM choice, submission archive.

## Goal
Ship: verified security posture, documentation that earns all 5 points, videos, and a
clean, scanned submission — with the stack kept running through Dec 18.

## Tasks
1. Security review: `/security-review` on the full codebase, threat-model refresh, OWASP
   ASVS L2 checklist, ETSI EN 303 645 provision mapping, dependency audit, CycloneDX SBOM.
   Fix or ADR every finding.
2. Documentation (5-point rubric): implementation (nodes, circuits, gateway, BLE, AWS,
   APIs, auth, web, **HTTPS**, **offline recovery**, **assistant model + data path**),
   file descriptions, results (screenshots/diagrams/readings), ≥5 lessons learned (full
   sentences), ≥5 challenges + resolutions, contributions table (each component = 100%),
   references (code, APIs, libraries, tutorials, AI tools).
3. README: overview, setup, API docs link, live URL, demo login (a dedicated demo account
   whose password is shared only via the README per course rules — rotate after grading),
   pitch + demo video links.
4. Videos per `docs/demo-checklist.md`: pitch ≤5 min, demo ≤20 min (7–10 UX + 7–10 code).
5. `npm run package:submission` → scanned archive (no `node_modules`, builds, or secrets).
6. Keep-alive plan for AWS through Dec 18, then a teardown/cost-control plan.

## Definition of done / Verification
Rubric table in `CLAUDE.md` fully checked; scans clean; archive uploaded by the user.

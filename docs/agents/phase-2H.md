# Phase 2H — Local end-to-end integration

**Status:** not started

## Goal
Prove the whole system works locally on real hardware before touching AWS, and turn the
proof into a repeatable demo script.

## Must read
`CLAUDE.md` §7 rubric table · all phase 2 briefs' "Verification" sections · `docs/local-dev.md`.

## Owned paths
`tests/e2e/` · `docs/demo-checklist.md` · `docs/results/` (screenshots, logs — scrubbed).

## Tasks
1. Automated e2e (Playwright + simulator) covering: register → claim 2 nodes → live
   readings → auto/manual switch → command → reported state → 5-min outage → backfill.
2. Hardware run of the same flow with both nRF52840 nodes and the ESP32-S3 against the
   local stack; capture evidence for the Results section of the docs.
3. `docs/demo-checklist.md`: step-by-step script for the milestone and final videos,
   mapped to the rubric rows.
4. File defects back to the owning phase (list them in the report); fix only test code here.

## Definition of done / Verification
All e2e tests pass; hardware checklist completed; evidence saved with no secrets (scan).

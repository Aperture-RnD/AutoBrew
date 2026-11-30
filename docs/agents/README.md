# Agent phase briefs

Each implementation phase is run by a newly spawned agent. The orchestrating session:
1. Confirms the phase's dependencies are done and verified.
2. Spawns the agent with: "Read `CLAUDE.md`, `docs/PLAN.md`, and `docs/agents/phase-<id>.md`,
   then execute the brief." Parallel code-writing phases use `isolation: "worktree"`.
3. Reviews the diff and reruns the brief's verification before dependent phases start.
4. Records outcome in the brief's **Status** line.

| Phase | Brief | Depends on | Status |
|---|---|---|---|
| 2A Secret scanning & CI | [phase-2A.md](phase-2A.md) | 1 | done (merged) |
| 2B Contracts | [phase-2B.md](phase-2B.md) | 1 | done (merged) |
| 2B.1 Contract revision + simulator | [phase-2B1.md](phase-2B1.md) | 2B | done (merged) |
| 2C Local stack | [phase-2C.md](phase-2C.md) | 2B, 2B.1 (sim), Docker | done (merged) |
| 2D Backend & IaC (+ web wiring, local HTTPS) | [phase-2D.md](phase-2D.md) | 2B, 2C, ADR-0009 to 0011 | done (2D-1 and 2D-2 merged) |
| 2E Web app | [phase-2E.md](phase-2E.md) | 2B.1 (sim), 2D | done (merged, wired to the backend in 2D-2) |
| 2F Node firmware | [phase-2F.md](phase-2F.md) | 2B, NCS | merged; verified on hardware for the milestone (one Pro Micro node, on-chip temperature) |
| 2G Gateway firmware | [phase-2G.md](phase-2G.md) | 2B, 2C, ESP-IDF | merged; verified on hardware for the milestone (BLE to the node, MQTT 5 mTLS to IoT Core) |
| 2H Local E2E | [phase-2H.md](phase-2H.md) | 2C–2G | not started |
| 3 AWS deploy (milestone) | [phase-3.md](phase-3.md) | 2H, AWS account | deployed in us-east-2 (ADR-0013); milestone demo done end to end on hardware |
| 4 Full features | [phase-4.md](phase-4.md) | 3 | 4A AI assistant merged; not enabled in AWS (no LLM chosen yet) |
| 5 Hardening & ship | [phase-5.md](phase-5.md) | 4 | 5A (final docs, dashboard polish, security backlog) in review |

Every brief uses the same sections: **Goal · Must read · Owned paths · Inputs/contracts ·
Tasks · Standards · Definition of done · Verification · Report back**.

# ADR-0010: Gateway connectivity status storage

- **Status:** Accepted (2026-10-28) — contract change to be implemented in phase 2D
- **Resolves:** ADR-0008 §3

## Context
Gateways publish retained `GatewayStatus {v, gatewayId, online, ts?, fw?, buffered?,
nodes?}` on `.../gw/{gatewayId}/status`, with `online:false` as the MQTT Last Will. It was
validated but not stored. Users need to tell "gateway offline" from "node offline" or
"sensor fault", and the offline-recovery demo (rubric: 3 pts) benefits from showing the
outage and the recovered backlog.

## Decision
1. **Current status:** `GW#<gatewayId>` / `STATUS` — online, since, lastSeen, fw, buffered,
   nodes; conditional write so an older event never overwrites a newer one.
2. **Outage history:** `GW#<gatewayId>` / `EV#<iso8601>` per online/offline transition
   (plus buffered count at reconnect), TTL 90 days.
3. **Source of truth for online/offline (Zero Trust):** in AWS, IoT Core lifecycle events
   (`$aws/events/presence/connected|disconnected/<clientId>`) via an IoT Rule; the
   gateway's own status messages only add detail (fw, buffered, nodes). Locally, the Last
   Will + status messages (Mosquitto has no lifecycle events), handled by the rule-bridge.
4. **Exposure:** gateways are not owned directly. The API returns a gateway summary
   (online, since, buffered) only to owners of a node bound to that gateway (META
   binding); never another owner's node IDs or firmware details. OpenAPI/shared updated.

## Consequences
One extra IoT Rule and a small schema/API addition; negligible cost (transitions are rare).
UI can annotate outages on charts and show live outage/recovery state during the demo.

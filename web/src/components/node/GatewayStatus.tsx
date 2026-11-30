/**
 * The bound gateway's connectivity (ADR-0010: `gateway` on node detail = online, since,
 * buffered). It lets a brewer tell "my gateway / Wi-Fi is down" from "this node is offline"
 * or "a sensor failed", and shows how many readings the gateway is holding to upload.
 * Only the cloud's view is shown; nothing here is inferred from the node's own data.
 */
import type { NodeDetailDto } from "../../api/endpoints";
import { LastSeen } from "../ui";

type GatewaySummary = NodeDetailDto["gateway"];

/** One-line gateway status for the node header. */
export function GatewayStatus({ gateway }: { gateway: GatewaySummary }) {
  if (gateway === null) {
    return (
      <span className="small muted" data-testid="gateway-status">
        Gateway: not connected yet
      </span>
    );
  }
  return (
    <span className="small" data-testid="gateway-status">
      <span className={`badge badge--${gateway.online ? "online" : "offline"}`}>
        Gateway {gateway.online ? "online" : "offline"}
      </span>{" "}
      <LastSeen iso={gateway.since} prefix="since" />
      {gateway.buffered !== null && gateway.buffered > 0 ? (
        <> - {gateway.buffered} buffered readings waiting to upload</>
      ) : null}
    </span>
  );
}

/** Callout when the gateway itself is offline (explains the gap and the backfill). */
export function GatewayOfflineNote({ gateway }: { gateway: GatewaySummary }) {
  if (gateway?.online !== false) return null;
  return (
    <p>
      Your gateway is offline (<LastSeen iso={gateway.since} prefix="since" />
      ). It keeps recording readings and uploads them when its internet connection is back.
    </p>
  );
}

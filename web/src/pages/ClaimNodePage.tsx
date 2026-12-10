/**
 * Add (claim) a node: node ID (from the node's USB console) + claim code (from provisioning),
 * optional name. The claim code is
 * normalized client-side (`normalizeClaimCode`: case, spaces, look-alike characters) exactly
 * as the API expects. A wrong code and an unknown node produce the same message, matching
 * the API's anti-enumeration behaviour. After claiming, the owner can pair the node.
 */
import { useState } from "react";
import type { SyntheticEvent } from "react";
import { Link } from "react-router";
import {
  NodeId,
  label as labelSchema,
  normalizeClaimCode,
  DISPLAY_NAME_MAX,
} from "@autobrew/shared";
import { ApiClientError } from "../api/client";
import type { NodeDetailDto } from "../api/endpoints";
import { useClaimNode, useNode } from "../api/queries";
import { PairingPanel } from "../components/node/PairingPanel";
import { Callout, ErrorState, Field, PageTitle } from "../components/ui";

export function ClaimNodePage() {
  const claim = useClaimNode();
  const [nodeId, setNodeId] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [fe, setFe] = useState<{ nodeId?: string; code?: string; name?: string }>({});
  const [claimed, setClaimed] = useState<NodeDetailDto | null>(null);

  /** Validates, normalizes and submits the claim. */
  function onSubmit(e: SyntheticEvent) {
    e.preventDefault();
    const errs: typeof fe = {};
    const id = nodeId.trim().toLowerCase();
    if (!NodeId.safeParse(id).success)
      errs.nodeId = "Enter the node ID exactly as printed, e.g. n-1a2b3c4d5e6f7081.";
    const normalized = normalizeClaimCode(code);
    if (normalized === null)
      errs.code = "Enter the 16-character claim code, e.g. 7KQ2-M9XD-4HPT-B0ZR.";
    const displayName = name.trim();
    if (displayName && !labelSchema(DISPLAY_NAME_MAX).safeParse(displayName).success) {
      errs.name = `Use 1 to ${DISPLAY_NAME_MAX} characters.`;
    }
    setFe(errs);
    if (Object.keys(errs).length > 0 || normalized === null) return;
    claim.mutate(
      { nodeId: id, claimCode: normalized, ...(displayName ? { displayName } : {}) },
      {
        onSuccess: (detail) => {
          setCode("");
          setClaimed(detail);
        },
      },
    );
  }

  if (claimed) return <Claimed initial={claimed} />;

  const failure = claim.error instanceof ApiClientError ? claim.error.failure : null;
  const friendly =
    failure?.kind === "http" && failure.status === 404
      ? "We couldn't match that node ID and claim code. Check both and try again."
      : failure?.kind === "http" && failure.status === 409
        ? "This node is already registered to another account. If you bought it second-hand, ask the previous owner to remove it."
        : failure?.kind === "http" && failure.status === 429
          ? "Too many attempts. Wait 15 minutes and try again."
          : null;

  return (
    <div className="card auth-card stack">
      <PageTitle title="Add a node">Add a node</PageTitle>
      <p className="muted">
        Node ID: connect the node over USB, open its serial console and type{" "}
        <code>autobrew label</code>. Claim code: created when the node was registered with{" "}
        <code>npm run provision</code>, saved in <code>secrets/aws/claim-codes.json</code>.
      </p>
      {claim.isError ? (
        friendly ? (
          <Callout tone="critical" role="alert">
            <p>{friendly}</p>
          </Callout>
        ) : (
          <ErrorState error={claim.error} context="Couldn't add the node" />
        )
      ) : null}
      <form className="form" onSubmit={onSubmit} noValidate>
        <Field
          label="Node ID"
          name="nodeId"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          value={nodeId}
          onChange={(e) => {
            setNodeId(e.target.value);
          }}
          error={fe.nodeId ?? null}
          required
        />
        <Field
          label="Claim code"
          name="claimCode"
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="characters"
          hint="Dashes and capitals are optional."
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
          }}
          error={fe.code ?? null}
          required
        />
        <Field
          label="Name (optional)"
          name="displayName"
          hint="For example “Saison fermenter”."
          maxLength={DISPLAY_NAME_MAX}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
          error={fe.name ?? null}
        />
        <button type="submit" className="button" disabled={claim.isPending}>
          {claim.isPending ? "Adding…" : "Add node"}
        </button>
      </form>
    </div>
  );
}

/** Success step: the node is on the account; offer pairing and live status. */
function Claimed({ initial }: { initial: NodeDetailDto }) {
  const node = useNode(initial.nodeId);
  const n = node.data ?? initial;
  return (
    <div className="stack">
      <div className="card stack">
        <PageTitle title="Node added">{n.displayName} is on your account</PageTitle>
        <p>
          {n.connectivity === "never"
            ? "It hasn't reported yet. If it's new, pair it with your gateway below."
            : "It's already reporting."}
        </p>
        <div className="row">
          <Link className="button" to={`/nodes/${encodeURIComponent(n.nodeId)}`}>
            Open {n.displayName}
          </Link>
          <Link className="button button--secondary" to="/dashboard">
            Go to dashboard
          </Link>
        </div>
      </div>
      <PairingPanel
        nodeId={n.nodeId}
        nodeName={n.displayName}
        connectivity={n.connectivity}
        outputs={n.device?.caps.outputs ?? []}
      />
    </div>
  );
}

/** Dashboard: one card per claimed node, with loading, empty and error states. */
import { Link } from "react-router";
import { useNodes } from "../api/queries";
import { NodeCard } from "../components/node/NodeCard";
import { ErrorState, PageTitle } from "../components/ui";

export function DashboardPage() {
  const nodes = useNodes();

  return (
    <>
      <div className="page-header">
        <div>
          <PageTitle title="Dashboard">Your fermentations</PageTitle>
          <p>Live readings from each node. Values refresh automatically.</p>
        </div>
        <Link className="button" to="/nodes/claim">
          Add a node
        </Link>
      </div>

      {nodes.isPending ? (
        <div className="card-grid" aria-busy="true">
          <div className="skeleton" />
          <div className="skeleton" />
          <span className="visually-hidden" role="status">
            Loading your nodes…
          </span>
        </div>
      ) : !nodes.data ? (
        <ErrorState
          error={nodes.error}
          onRetry={() => void nodes.refetch()}
          context="Couldn't load your nodes"
        />
      ) : nodes.data.items.length === 0 ? (
        <div className="card stack">
          <h2>No nodes yet</h2>
          <p>
            Add your first AutoBrew node with its node ID and claim code. To get the node ID,
            connect the node to a computer over USB, open its serial console and type{" "}
            <code>autobrew label</code>. The claim code is created when the node is registered in
            AWS with <code>npm run provision</code>, which saves it in{" "}
            <code>secrets/aws/claim-codes.json</code> on the computer that ran it. The node will
            appear here as soon as it reports.
          </p>
          <div>
            <Link className="button" to="/nodes/claim">
              Add your first node
            </Link>
          </div>
        </div>
      ) : (
        <>
          {nodes.isError ? (
            <ErrorState
              error={nodes.error}
              onRetry={() => void nodes.refetch()}
              context="Couldn't refresh; showing the last data we received"
            />
          ) : null}
          <div className="card-grid card-grid--3">
            {nodes.data.items.map((n) => (
              <NodeCard key={n.nodeId} node={n} />
            ))}
          </div>
        </>
      )}
    </>
  );
}

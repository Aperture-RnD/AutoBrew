/**
 * Architecture: how the two sensor nodes, the gateway, AWS services and the web app connect
 * (requirement §12). The diagram is inline SVG with a text alternative; colours come from
 * CSS classes (no inline styles).
 */
import { SystemDiagram } from "../components/SystemDiagram";
import { PageTitle } from "../components/ui";

export function ArchitecturePage() {
  return (
    <div className="stack">
      <div>
        <PageTitle title="Architecture">How AutoBrew works</PageTitle>
        <p className="muted prose">
          Two sensor nodes talk to one gateway over encrypted Bluetooth. The gateway publishes to
          AWS IoT Core over mutually authenticated TLS. AWS stores readings and serves them to this
          app through an authenticated HTTPS API.
        </p>
      </div>

      <SystemDiagram />

      <div className="card-grid">
        <section className="card prose">
          <h2>Readings: node to dashboard</h2>
          <ol>
            <li>
              Each node samples its sensors and sends a reading over an encrypted, authenticated
              Bluetooth link.
            </li>
            <li>
              The gateway timestamps it and publishes JSON to the node's own MQTT topic in AWS IoT
              Core.
            </li>
            <li>
              An IoT Rule hands it to an ingest function that validates it and stores it in
              DynamoDB.
            </li>
            <li>
              This app asks the API for your nodes; the API checks your sign-in and that you own
              each node.
            </li>
          </ol>
        </section>
        <section className="card prose">
          <h2>Commands: dashboard to one node</h2>
          <ol>
            <li>
              You press a control; the API checks your sign-in, ownership and that the command is
              allowed.
            </li>
            <li>
              The command is published only to that node's topic, with an ID, sequence number and
              expiry.
            </li>
            <li>The gateway forwards it only to the Bluetooth connection bonded to that node.</li>
            <li>
              The node validates it, applies it, and replies with its actual state, which is what
              you see.
            </li>
          </ol>
        </section>
        <section className="card prose">
          <h2>Offline recovery</h2>
          <p>
            If the gateway loses its internet connection, it keeps receiving readings and stores
            them in flash with their node ID and receive time. On reconnect it uploads them with
            their original timestamps. They are stored as history, marked as recovered, and never
            overwrite the latest status.
          </p>
        </section>
        <section className="card prose">
          <h2>Security layers</h2>
          <ul>
            <li>Bluetooth LE Secure Connections with a per-node passkey, plus an accept list.</li>
            <li>
              Per-gateway X.509 certificates and an IoT policy limited to the gateway's own topics.
            </li>
            <li>
              Amazon Cognito sign-in (SRP, email-verified accounts) and ownership checks on every
              API call.
            </li>
            <li>
              HTTPS only, strict Content Security Policy, and tokens kept in memory, never in
              storage.
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}

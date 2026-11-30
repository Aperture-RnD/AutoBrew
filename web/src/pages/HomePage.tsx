/** Home: what AutoBrew is, what it measures, what it does automatically (requirement §12). */
import { Link } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { PageTitle } from "../components/ui";

const FEATURES = [
  {
    title: "Monitoring",
    body: "Each node reads its sensors on a fixed interval and reports temperature and other readings. Each node has its own page on the dashboard.",
  },
  {
    title: "Automatic alerts",
    body: "Each reading has an alert range, for example 18 to 21 °C for an ale. Outside the range, the node turns on its indicator LED itself, with or without internet.",
  },
  {
    title: "Sensor faults",
    body: "A sensor that stops responding is shown as “no reading” and turns the alert on. Old values are never shown as current.",
  },
  {
    title: "Offline recovery",
    body: "If Wi-Fi drops, the gateway stores readings and uploads them later with their original timestamps. Recovered readings are marked in the history.",
  },
  {
    title: "Manual control",
    body: "Switch a node between automatic and manual mode, set indicators by hand, and change alert ranges. The app shows the state the node reports.",
  },
  {
    title: "Security",
    body: "Bluetooth pairing with a passkey, mutual TLS to AWS IoT Core, HTTPS for the web app, and a claim code to add each node to an account.",
  },
];

export function HomePage() {
  const { status } = useAuth();
  return (
    <div className="stack">
      <section className="hero">
        <PageTitle title="Fermentation monitoring">AutoBrew: Fermentation Monitor</PageTitle>
        <p className="lead">
          Fermentation monitoring for ale, lager and mead. Wireless sensor nodes on each fermenter,
          a gateway that sends readings to AWS, and a web dashboard.
        </p>
        <div className="row">
          {status === "signedIn" ? (
            <Link className="button" to="/dashboard">
              Go to your dashboard
            </Link>
          ) : (
            <>
              <Link className="button" to="/register">
                Create an account
              </Link>
              <Link className="button button--secondary" to="/login">
                Sign in
              </Link>
            </>
          )}
        </div>
      </section>

      <section aria-labelledby="features">
        <h2 id="features">Features</h2>
        <ul className="feature-list">
          {FEATURES.map((f) => (
            <li key={f.title} className="card">
              <h3>{f.title}</h3>
              <p>{f.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="card prose" aria-labelledby="hw">
        <h2 id="hw">Hardware</h2>
        <ul>
          <li>
            <strong>Sensor nodes</strong>: Nordic nRF52840 with a DS18B20 temperature probe and an
            SHT30 temperature and humidity sensor.
          </li>
          <li>
            <strong>Outputs</strong>: indicator LEDs. AutoBrew is monitor-only: no heating, cooling
            or pumps.
          </li>
          <li>
            <strong>Automatic mode</strong>: each indicator follows an alert rule (above, below or
            outside a range, with hysteresis). Manual mode sets indicators from the app. A node that
            loses its gateway returns to automatic mode.
          </li>
          <li>
            <strong>Gateway</strong>: ESP32-S3. Relays the nodes to AWS IoT Core and sends each
            command only to the node it addresses.
          </li>
        </ul>
      </section>
    </div>
  );
}

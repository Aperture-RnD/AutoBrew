/**
 * Home: what AutoBrew is, its sensors and outputs, what it does automatically, how the parts
 * connect, and who built what (requirement §12).
 */
import { useState } from "react";
import { Link } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { ContributionTable } from "../components/ContributionTable";
import { SystemDiagram } from "../components/SystemDiagram";
import { PageTitle } from "../components/ui";
import { TEAM } from "../content/team";

/** Public pitch video on YouTube. */
const PITCH_VIDEO_URL = "https://youtu.be/VkSPOg-xUQE";

/**
 * Videos embedded on the page. They use YouTube's privacy-enhanced (no-cookie) player, the
 * only frame source the CSP allows (`frame-src` in http-security.ts).
 */
const VIDEOS = [
  { id: "VkSPOg-xUQE", title: "AutoBrew pitch video" },
  { id: "XyGy1yLAfvg", title: "AutoBrew demonstration video" },
  { id: "9iqfVEu1SXs", title: "AutoBrew milestone demo video" },
] as const;

/** The public demo (separate build under /demo/, simulated data only). */
const DEMO_URL = "/demo/";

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

/**
 * One video, loaded on request: nothing is fetched from YouTube until the visitor clicks
 * Play (privacy, and no third-party markup on the page before then). Then the no-cookie
 * player replaces the button and starts playing.
 */
function VideoCard({ id, title }: { id: string; title: string }) {
  const [playing, setPlaying] = useState(false);
  return (
    <figure className="card video">
      {playing ? (
        <iframe
          src={`https://www.youtube-nocookie.com/embed/${id}?autoplay=1`}
          title={title}
          referrerPolicy="strict-origin-when-cross-origin"
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
        />
      ) : (
        <button
          type="button"
          className="video__play"
          onClick={() => {
            setPlaying(true);
          }}
        >
          <span aria-hidden="true">▶</span> Play: {title}
        </button>
      )}
      <figcaption>
        {title} (
        <a href={`https://www.youtube.com/watch?v=${id}`} rel="noopener noreferrer">
          watch on YouTube
        </a>
        )
      </figcaption>
    </figure>
  );
}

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
          <a className="button button--secondary" href={PITCH_VIDEO_URL} rel="noopener noreferrer">
            Watch the pitch video
          </a>
        </div>
      </section>

      {__AUTOBREW_DEMO__ ? null : (
        <section className="callout callout--info" aria-labelledby="try-demo">
          <h2 id="try-demo">Try it without hardware</h2>
          <p>
            The demo runs the whole app on simulated fermenters, so you can try alerts, a broken
            sensor, a gateway outage with offline recovery, manual control and failed commands in a
            few minutes. Open it, then use the Testing Tools panel at the top of the page.
          </p>
          <p>
            {/* Plain <a>: the demo is a separate app under /demo/, not a route of this one. */}
            <a className="button" href={DEMO_URL}>
              Try the demo (no hardware needed)
            </a>
          </p>
        </section>
      )}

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

      <section className="stack" aria-labelledby="videos">
        <h2 id="videos">Videos</h2>
        <div className="card-grid">
          {VIDEOS.map((v) => (
            <VideoCard key={v.id} id={v.id} title={v.title} />
          ))}
        </div>
      </section>

      <section className="stack" aria-labelledby="connect">
        <h2 id="connect">How it connects</h2>
        <p className="prose">
          Two sensor nodes send readings over encrypted Bluetooth LE to one ESP32-S3 gateway. The
          gateway publishes them to AWS IoT Core over MQTT with TLS, and an IoT Rule stores them in
          DynamoDB. This web app reads them through API Gateway and Lambda over HTTPS, and commands
          travel back the same way to the one node they are for.{" "}
          <Link to="/architecture">More on the architecture</Link>
        </p>
        <SystemDiagram />
      </section>

      <section className="card" aria-labelledby="team">
        <h2 id="team">Team</h2>
        <ul className="prose">
          {TEAM.map((m) => (
            <li key={m.name}>
              <strong>{m.name}</strong>: {m.contributions.join("; ")}.
            </li>
          ))}
        </ul>
        <h3 id="team-split">Contribution by component</h3>
        <ContributionTable labelId="team-split" />
        <p>
          <Link to="/team">More about the team</Link>
        </p>
      </section>
    </div>
  );
}

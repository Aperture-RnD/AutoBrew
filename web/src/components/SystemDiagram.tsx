/**
 * System diagram: how the two sensor nodes, the gateway, AWS services and the web app connect
 * (requirement §12). Shared by the Home and Architecture pages. Inline SVG with a text
 * alternative; colours come from CSS classes (no inline styles, so the strict CSP holds).
 */

interface Box {
  x: number;
  y: number;
  w: number;
  title: string;
  sub: string;
  tone: "edge" | "cloud" | "plain";
}

const BOXES: Box[] = [
  { x: 10, y: 20, w: 170, title: "Sensor node A", sub: "nRF52840, sensors + LEDs", tone: "edge" },
  { x: 10, y: 140, w: 170, title: "Sensor node B", sub: "nRF52840, sensors + LEDs", tone: "edge" },
  { x: 250, y: 80, w: 180, title: "Gateway", sub: "ESP32-S3, offline buffer", tone: "edge" },
  { x: 500, y: 80, w: 170, title: "AWS IoT Core", sub: "MQTT broker, IoT Rule", tone: "cloud" },
  { x: 740, y: 80, w: 150, title: "DynamoDB", sub: "latest, history, cmds", tone: "cloud" },
  { x: 740, y: 230, w: 150, title: "Lambda", sub: "API handlers", tone: "cloud" },
  { x: 500, y: 230, w: 170, title: "API Gateway", sub: "Cognito auth, HTTPS", tone: "cloud" },
  { x: 10, y: 260, w: 170, title: "Your browser", sub: "dashboard, controls", tone: "plain" },
];

const H = 64;

/** Arrow between two points with an optional label. */
function Arrow({
  x1,
  y1,
  x2,
  y2,
  label,
  lx,
  ly,
}: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  label: string;
  lx: number;
  ly: number;
}) {
  const ang = Math.atan2(y2 - y1, x2 - x1);
  const head = `${x2},${y2} ${x2 - 9 * Math.cos(ang - 0.4)},${y2 - 9 * Math.sin(ang - 0.4)} ${x2 - 9 * Math.cos(ang + 0.4)},${y2 - 9 * Math.sin(ang + 0.4)}`;
  return (
    <g>
      <line className="arch-arrow" x1={x1} y1={y1} x2={x2} y2={y2} />
      <polygon className="arch-arrow-head" points={head} />
      <text className="arch-edge-label" x={lx} y={ly} textAnchor="middle">
        {label}
      </text>
    </g>
  );
}

/** The connection diagram as a card-styled figure. */
export function SystemDiagram() {
  return (
    <figure className="card arch-diagram">
      <svg viewBox="0 0 900 340" role="img" aria-labelledby="arch-title arch-desc">
        <title id="arch-title">AutoBrew system architecture</title>
        <desc id="arch-desc">
          Sensor nodes A and B connect over Bluetooth Low Energy to the gateway. The gateway
          connects over MQTT with TLS to AWS IoT Core, whose rule stores data in DynamoDB. The web
          app calls API Gateway over HTTPS; API Gateway invokes Lambda functions that read DynamoDB
          and publish commands back through IoT Core to the gateway and on to the addressed node.
        </desc>
        {BOXES.map((b) => (
          <g key={b.title}>
            <rect
              className={`arch-box${b.tone === "plain" ? "" : ` arch-box--${b.tone}`}`}
              x={b.x}
              y={b.y}
              width={b.w}
              height={H}
              rx={10}
            />
            <text className="arch-label" x={b.x + b.w / 2} y={b.y + 27} textAnchor="middle">
              {b.title}
            </text>
            <text className="arch-sub" x={b.x + b.w / 2} y={b.y + 47} textAnchor="middle">
              {b.sub}
            </text>
          </g>
        ))}
        <Arrow x1={180} y1={52} x2={250} y2={100} label="BLE (LESC)" lx={205} ly={62} />
        <Arrow x1={180} y1={172} x2={250} y2={128} label="BLE (LESC)" lx={205} ly={176} />
        <Arrow x1={430} y1={112} x2={500} y2={112} label="MQTT/TLS" lx={465} ly={104} />
        <Arrow x1={670} y1={112} x2={740} y2={112} label="IoT Rule" lx={705} ly={104} />
        <Arrow x1={815} y1={230} x2={815} y2={144} label="read" lx={838} ly={190} />
        <Arrow x1={740} y1={262} x2={670} y2={262} label="invoke" lx={705} ly={254} />
        <Arrow x1={585} y1={230} x2={585} y2={144} label="commands" lx={548} ly={190} />
        <Arrow x1={180} y1={292} x2={500} y2={292} label="HTTPS + JWT" lx={340} ly={310} />
      </svg>
    </figure>
  );
}

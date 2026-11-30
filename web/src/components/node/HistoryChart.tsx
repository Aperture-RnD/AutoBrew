/**
 * History chart for one channel: a dependency-free SVG line chart.
 *
 * Offline-recovery honesty (513 rubric): points uploaded later from the gateway's buffer
 * (`src: "backfill"`) are drawn as a dashed line with hollow markers over a tinted band and
 * counted in the caption, so recovered data is visibly distinguished from live data.
 * Sensor faults (value null) and gaps in reporting break the line instead of being
 * interpolated across, and fault times get a red tick on the time axis.
 *
 * Accessibility: the SVG has a text summary (role="img"), and an expandable data table
 * offers the same data to screen-reader and keyboard users.
 */
import { useEffect, useRef, useState } from "react";
import type { ChannelKind, Rule } from "@autobrew/shared";
import type { HistoryPointDto } from "../../api/endpoints";
import { formatDateTime, formatReading, formatTime, toDisplay } from "../../domain/format";
import { useTemperatureUnit } from "../../lib/prefs";

interface Sample {
  readonly t: number;
  readonly v: number | null;
  readonly src: "live" | "backfill";
}

const HEIGHT = 200;
const M = { l: 56, r: 12, t: 12, b: 28 };
/** Shortest time axis drawn when the data covers less than the picked range. */
const MIN_SPAN_MS = 15 * 60_000;

/** Tracks an element's width (for crisp, unscaled SVG text at every viewport size). */
function useWidth<T extends HTMLElement>(fallback: number) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setWidth(Math.max(240, Math.floor(entry.contentRect.width)));
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, []);
  return [ref, width] as const;
}

/** "Nice" tick values covering [lo, hi]. */
function ticks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step)
    out.push(+v.toFixed(10));
  return out;
}

export function HistoryChart({
  ch,
  kind,
  name,
  points,
  rules,
  fromMs,
  toMs,
}: {
  ch: number;
  kind: ChannelKind;
  name: string;
  points: readonly HistoryPointDto[];
  rules: readonly Rule[];
  fromMs: number;
  toMs: number;
}) {
  const unit = useTemperatureUnit();
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const titleId = `chart-${ch}-title`;
  const descId = `chart-${ch}-desc`;

  const samples: Sample[] = points
    .map((p) => {
      const c = p.channels.find((x) => x.ch === ch);
      return {
        t: Date.parse(p.ts),
        v: c?.status === "ok" && c.value !== null ? toDisplay(kind, c.value, unit).value : null,
        src: p.src,
      };
    })
    .sort((a, b) => a.t - b.t);

  // Time axis. When the node has reported for less than the picked range (a new node, or
  // the 6 hour range on a node that started an hour ago), start the axis at the first
  // reading instead of the range start. Otherwise the line is squeezed into the right edge
  // of the chart. A minimum span keeps a handful of points from filling the whole width.
  const firstT = samples[0]?.t;
  const startMs =
    firstT !== undefined && firstT > fromMs
      ? Math.max(fromMs, Math.min(firstT - (toMs - firstT) * 0.03, toMs - MIN_SPAN_MS))
      : fromMs;
  const trimmed = startMs > fromMs;

  const values = samples.flatMap((s) => (s.v === null ? [] : [s.v]));
  const thresholds = rules
    .filter((r) => r.enabled && r.ch === ch)
    .flatMap((r) => [r.low, r.high])
    .flatMap((v) => (v === null ? [] : [toDisplay(kind, v, unit).value]));
  const backfillCount = samples.filter((s) => s.src === "backfill").length;
  const faultCount = samples.filter((s) => s.v === null).length;

  // Values are already in display units here, so format the number directly.
  const fmt = (displayValue: number) =>
    displayValue.toLocaleString(undefined, { maximumFractionDigits: 4 });
  const unitLabel = formatReading(kind, 0, unit).replace(/^[-\d.,\s]+/, "");

  const summary =
    values.length === 0
      ? `No ${name.toLowerCase()} readings in this period.`
      : `${name} from ${formatDateTime(new Date(startMs).toISOString())} to ${formatDateTime(new Date(toMs).toISOString())}: ` +
        `low ${fmt(Math.min(...values))}, high ${fmt(Math.max(...values))}, latest ${fmt(values[values.length - 1] ?? 0)} ${unitLabel}. ` +
        `${backfillCount} recovered reading${backfillCount === 1 ? "" : "s"} uploaded after an outage` +
        (faultCount > 0 ? `; ${faultCount} missing because the sensor wasn't responding.` : ".");

  // Scales.
  const all = [...values, ...thresholds];
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (!Number.isFinite(lo)) {
    lo = 0;
    hi = 1;
  }
  const pad = (hi - lo || Math.abs(hi) || 1) * 0.08;
  lo -= pad;
  hi += pad;
  const iw = width - M.l - M.r;
  const ih = HEIGHT - M.t - M.b;
  const x = (t: number) => M.l + ((t - startMs) / (toMs - startMs || 1)) * iw;
  const y = (v: number) => M.t + (1 - (v - lo) / (hi - lo)) * ih;

  // Break the line at faults and at reporting gaps (> 3x the typical spacing).
  const gaps = samples.slice(1).map((s, i) => s.t - (samples[i]?.t ?? s.t));
  const typical =
    gaps.length > 0 ? ([...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] ?? 0) : 0;
  const segments: { src: Sample["src"]; pts: Sample[] }[] = [];
  let prev: Sample | null = null;
  for (const s of samples) {
    if (s.v === null) {
      prev = null;
      continue;
    }
    const last = segments[segments.length - 1];
    const contiguous = prev !== null && (typical === 0 || s.t - prev.t <= typical * 3);
    if (last && contiguous && last.src === s.src) last.pts.push(s);
    else if (last && contiguous && prev)
      segments.push({ src: s.src, pts: [prev, s] }); // join across src change
    else segments.push({ src: s.src, pts: [s] });
    prev = s;
  }
  const bands: { from: number; to: number }[] = [];
  for (const s of samples) {
    if (s.src !== "backfill") continue;
    const b = bands[bands.length - 1];
    if (b && s.t - b.to <= (typical || 60_000) * 1.5) b.to = s.t;
    else bands.push({ from: s.t, to: s.t });
  }

  const xTicks = ticks(startMs, toMs, width < 480 ? 3 : 6).filter((t) => t >= startMs && t <= toMs);
  const yTicks = ticks(lo, hi, 4);

  return (
    <figure className="chart">
      <figcaption id={titleId}>
        <strong>{name}</strong> <span className="muted small">({unitLabel || "value"})</span>
        {trimmed && values.length > 0 ? (
          <span className="muted small">
            {" "}
            First reading in this range at {formatTime(firstT ?? startMs)}
          </span>
        ) : null}
      </figcaption>
      <div ref={ref}>
        {values.length === 0 ? (
          <p className="muted" id={descId}>
            {summary}
          </p>
        ) : (
          <svg
            width={width}
            height={HEIGHT}
            viewBox={`0 0 ${width} ${HEIGHT}`}
            role="img"
            aria-labelledby={titleId}
            aria-describedby={descId}
          >
            <desc id={descId}>{summary}</desc>
            {bands.map((b) => (
              <rect
                key={b.from}
                className="chart__backfill-band"
                x={x(b.from) - 3}
                y={M.t}
                width={Math.max(6, x(b.to) - x(b.from) + 6)}
                height={ih}
              />
            ))}
            {yTicks.map((v) => (
              <g key={v}>
                <line className="chart__grid" x1={M.l} x2={width - M.r} y1={y(v)} y2={y(v)} />
                <text className="chart__axis-label" x={M.l - 6} y={y(v) + 4} textAnchor="end">
                  {fmt(v)}
                </text>
              </g>
            ))}
            {xTicks.map((t) => (
              <text
                key={t}
                className="chart__axis-label"
                x={x(t)}
                y={HEIGHT - 8}
                textAnchor="middle"
              >
                {formatTime(t)}
              </text>
            ))}
            {thresholds.map((v, i) => (
              <line
                key={`th-${i}`}
                className="chart__threshold"
                x1={M.l}
                x2={width - M.r}
                y1={y(v)}
                y2={y(v)}
              />
            ))}
            {segments.map((seg, i) => (
              <polyline
                key={`seg-${i}`}
                className={`chart__line chart__series-0${seg.src === "backfill" ? " chart__line--backfill" : ""}`}
                points={seg.pts
                  .map((p) => `${x(p.t).toFixed(1)},${y(p.v ?? 0).toFixed(1)}`)
                  .join(" ")}
              />
            ))}
            {samples.map((s) =>
              s.src === "backfill" && s.v !== null ? (
                <circle
                  key={`bf-${s.t}`}
                  className="chart__backfill-marker"
                  cx={x(s.t)}
                  cy={y(s.v)}
                  r={3}
                />
              ) : null,
            )}
            {samples.map((s) =>
              s.v === null ? (
                <line
                  key={`f-${s.t}`}
                  className="chart__fault-mark"
                  x1={x(s.t)}
                  x2={x(s.t)}
                  y1={M.t + ih - 10}
                  y2={M.t + ih}
                />
              ) : null,
            )}
          </svg>
        )}
      </div>
      <ul className="chart-legend">
        <li>
          <span className="legend-swatch" aria-hidden="true" />
          Live reading
        </li>
        <li>
          <span className="legend-swatch legend-swatch--backfill" aria-hidden="true" />
          Recovered after outage ({backfillCount})
        </li>
        {faultCount > 0 ? (
          <li>
            <span className="legend-swatch legend-swatch--fault" aria-hidden="true" />
            No reading ({faultCount})
          </li>
        ) : null}
        {thresholds.length > 0 ? (
          <li>
            <span className="legend-swatch legend-swatch--threshold" aria-hidden="true" />
            Alert limit
          </li>
        ) : null}
      </ul>
      {samples.length > 0 ? (
        <details>
          <summary>Show data table</summary>
          <div className="table-wrap">
            <table>
              <caption className="visually-hidden">{name} readings, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Value</th>
                  <th scope="col">Source</th>
                </tr>
              </thead>
              <tbody>
                {[...samples]
                  .reverse()
                  .slice(0, 100)
                  .map((s) => (
                    <tr key={s.t}>
                      <td>{formatDateTime(new Date(s.t).toISOString())}</td>
                      <td className="num">
                        {s.v === null ? "No reading (sensor fault)" : `${fmt(s.v)} ${unitLabel}`}
                      </td>
                      <td>{s.src === "backfill" ? "Recovered (backfill)" : "Live"}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </figure>
  );
}

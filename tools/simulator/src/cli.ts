#!/usr/bin/env node
/**
 * CLI: run a scenario and print/write its event stream as JSON Lines.
 *
 *   npm run sim -- --scenario sensor-disconnect-reconnect --seed 1 [--out events.jsonl]
 *   npm run sim -- --list
 *
 * Options: --scenario <name> · --seed <int> (default 1) · --out <file> (default stdout) ·
 * --start <ISO-8601> · --duration <ms|30m|2h|7d> · --list. A summary (event counts and the
 * self-check that every valid uplink passes the shared schemas and every invalid one fails
 * for its intended reason) goes to stderr; the exit code is 1 if the self-check fails.
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { epochMsToIso } from '@autobrew/shared';
import { checkIngest } from './ingest.js';
import { SCENARIOS, runScenario } from './scenarios/index.js';

/** Parses `90000`, `30m`, `2h`, `7d`, `45s`. */
function parseDuration(s: string): number {
  const m = /^(\d+)(ms|s|m|h|d)?$/.exec(s);
  if (!m?.[1]) throw new Error(`invalid duration "${s}"`);
  const mult = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? 'ms'] ?? 1;
  return Number(m[1]) * mult;
}

/** Entry point. */
function main(): number {
  const { values } = parseArgs({
    options: {
      scenario: { type: 'string' },
      seed: { type: 'string', default: '1' },
      out: { type: 'string' },
      start: { type: 'string' },
      duration: { type: 'string' },
      list: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values.list || values.scenario === undefined) {
    for (const s of SCENARIOS.values()) process.stdout.write(`${s.name.padEnd(30)} ${s.title}\n`);
    if (!values.list) process.stderr.write('\nusage: npm run sim -- --scenario <name> [--seed 42] [--out events.jsonl]\n');
    return values.list ? 0 : 2;
  }
  const seed = Number(values.seed);
  if (!Number.isInteger(seed)) throw new Error('--seed must be an integer');
  const run = runScenario(values.scenario, {
    seed,
    ...(values.start === undefined ? {} : { startMs: Date.parse(values.start) }),
    ...(values.duration === undefined ? {} : { durationMs: parseDuration(values.duration) }),
  });

  let mismatches = 0;
  const lines = run.events.map((e) => {
    if (e.direction === 'uplink') {
      const r = checkIngest(e, run.sim.bindings);
      const okAsExpected = e.valid ? r.ok : !r.ok && r.reason === e.expect;
      if (!okAsExpected) {
        mismatches++;
        process.stderr.write(`self-check FAILED at #${e.index} ${e.topic}: ${JSON.stringify(r.ok ? 'accepted' : r)}\n`);
      }
    }
    return JSON.stringify({ ...e, iso: epochMsToIso(e.at) });
  });
  const text = `${lines.join('\n')}\n`;
  if (values.out) writeFileSync(values.out, text);
  else process.stdout.write(text);

  const up = run.events.filter((e) => e.direction === 'uplink');
  const invalid = up.filter((e) => !e.valid).length;
  process.stderr.write(
    `scenario ${run.scenario.name} seed ${seed}: ${run.events.length} events ` +
      `(${up.length} uplink, ${invalid} deliberately invalid, ${run.events.length - up.length} downlink) ` +
      `${epochMsToIso(run.sim.startMs)} .. ${epochMsToIso(run.endMs)}; self-check ${mismatches === 0 ? 'OK' : `${mismatches} mismatch(es)`}\n`,
  );
  return mismatches === 0 ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (e) {
  process.stderr.write(`autobrew-sim: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 2;
}

/**
 * Deterministic discrete-event simulation: an injectable clock (simulation time, epoch ms)
 * plus a time-ordered action queue. Nothing here touches the network or the wall clock;
 * transports (MQTT, MSW, real-time playback) sit on top and consume the event stream.
 */
import {
  WIRE_VERSION,
  commandTtlS,
  nodeTopic,
  parseTopic,
  type Command,
  type CommandParams,
} from '@autobrew/shared';
import { VirtualGateway, LATENCY, type GatewayOptions, type NodeSpec, VirtualNode } from './devices.js';
import type { SimEvent, SimEventListener } from './events.js';
import { createRng, uuidV4, type Rng } from './rng.js';

/** Default simulation start: 2026-10-20T12:00:00.000Z (fixed, so streams are reproducible). */
export const DEFAULT_START_MS = Date.parse('2026-10-20T12:00:00.000Z');

/** Simulation options. */
export interface SimulationOptions {
  /** PRNG seed; same seed + same scenario => identical stream. Default 1. */
  seed?: number;
  /** Simulation start time (epoch ms). Default {@link DEFAULT_START_MS}. */
  startMs?: number;
}

/** Event fields a producer supplies; `index` and `at` are assigned by the simulation. */
export type EmitInput = Omit<SimEvent, 'index' | 'at'>;

/** Options when the scenario acts as the cloud and issues a command. */
export interface PublishCommandOptions {
  /** Client-requested TTL (s); the API rules of `commandTtlS` apply. */
  ttlS?: number;
  /** Override the cloud-assigned seq (to simulate replays). */
  seq?: number;
  /** Override the cmdId (to simulate a duplicate retransmission). */
  cmdId?: string;
  /** Override issuedAt/expiresAt (to simulate stale/expired commands). */
  issuedAt?: number;
  expiresAt?: number;
  /** Extra fields merged into the payload (to simulate schema violations). */
  extra?: Record<string, unknown>;
  tags?: string[];
  note?: string;
}

interface Action {
  at: number;
  order: number;
  fn: (t: number) => void;
}

/** The simulation: clock, queue, devices and the emitted event stream. */
export class Simulation {
  readonly seed: number;
  readonly startMs: number;
  readonly rng: Rng;
  /** Current simulation time (epoch ms). */
  now: number;
  readonly gateways = new Map<string, VirtualGateway>();
  /** nodeId -> its gateway (the cloud's META binding). */
  readonly bindings = new Map<string, string>();
  readonly events: SimEvent[] = [];
  private readonly queue: Action[] = [];
  private order = 0;
  private readonly listeners = new Set<SimEventListener>();
  /** Per-node cloud command counter (META.cmdSeq). */
  private readonly cloudSeq = new Map<string, number>();
  private readonly cmdRng: Rng;

  /** Creates an empty simulation. */
  constructor(opts: SimulationOptions = {}) {
    this.seed = opts.seed ?? 1;
    this.startMs = opts.startMs ?? DEFAULT_START_MS;
    this.now = this.startMs;
    this.rng = createRng(this.seed);
    this.cmdRng = this.rng.fork('cloud-commands');
  }

  /** Schedules `fn` at simulation time `at` (clamped to now; FIFO for equal times). */
  schedule(at: number, fn: (t: number) => void): void {
    const a: Action = { at: Math.max(at, this.now), order: this.order++, fn };
    // Binary insertion keeps the queue sorted by (at, order).
    let lo = 0;
    let hi = this.queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const m = this.queue[mid];
      if (m && (m.at < a.at || (m.at === a.at && m.order < a.order))) lo = mid + 1;
      else hi = mid;
    }
    this.queue.splice(lo, 0, a);
  }

  /** Runs `fn` at `firstAt` and then every `intervalMs()` (re-read each time). */
  every(firstAt: number, intervalMs: () => number, fn: (t: number) => void): void {
    const tick = (t: number): void => {
      fn(t);
      this.schedule(t + intervalMs(), tick);
    };
    this.schedule(firstAt, tick);
  }

  /** Appends an event at the current time and notifies listeners. */
  emit(e: EmitInput): SimEvent {
    const ev: SimEvent = { ...e, index: this.events.length, at: this.now };
    this.events.push(ev);
    for (const l of this.listeners) l(ev);
    return ev;
  }

  /** Subscribes to events as they are produced; returns an unsubscribe function. */
  on(listener: SimEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Advances the clock to `ms`, running every due action in order, and returns the events
   * produced by this call. Use for fast-forward (one big step) or real time (small steps).
   */
  advanceTo(ms: number): SimEvent[] {
    const from = this.events.length;
    for (;;) {
      const head = this.queue[0];
      if (!head || head.at > ms) break;
      this.queue.shift();
      this.now = head.at;
      head.fn(head.at);
    }
    this.now = Math.max(this.now, ms);
    return this.events.slice(from);
  }

  /** Adds a gateway. */
  addGateway(opts: GatewayOptions): VirtualGateway {
    const gw = new VirtualGateway(this, opts);
    this.gateways.set(gw.gatewayId, gw);
    return gw;
  }

  /** Adds a node to a gateway (and records the cloud binding). */
  addNode(gw: VirtualGateway, spec: NodeSpec, firstSampleAt?: number): VirtualNode {
    const node = new VirtualNode(spec);
    this.bindings.set(node.nodeId, gw.gatewayId);
    gw.attach(node, firstSampleAt ?? this.now + 1_000);
    return node;
  }

  /** Finds a node by ID across gateways. */
  node(nodeId: string): VirtualNode {
    for (const gw of this.gateways.values()) {
      const n = gw.nodes.get(nodeId);
      if (n) return n;
    }
    throw new Error(`unknown node ${nodeId}`);
  }

  /** Next cloud seq for a node (what the API's atomic META counter would return). */
  private nextSeq(nodeId: string): number {
    const s = (this.cloudSeq.get(nodeId) ?? 0) + 1;
    this.cloudSeq.set(nodeId, s);
    return s;
  }

  /**
   * Acts as the CLOUD: builds a command exactly like the API would (cmdId, per-node seq,
   * issuedAt/expiresAt via `commandTtlS`), emits it as a `downlink` event on the node's
   * `cmd` topic, and delivers it to the bound gateway after broker latency.
   * Overrides in `opts` produce deliberately stale/replayed/invalid commands.
   */
  publishCommand(nodeId: string, params: CommandParams, opts: PublishCommandOptions = {}): Command {
    const gatewayId = this.bindings.get(nodeId);
    if (gatewayId === undefined) throw new Error(`node ${nodeId} is not bound to a gateway`);
    const issuedAt = opts.issuedAt ?? this.now;
    const cmd = {
      v: WIRE_VERSION,
      cmdId: opts.cmdId ?? uuidV4(this.cmdRng),
      nodeId,
      seq: opts.seq ?? this.nextSeq(nodeId),
      issuedAt,
      expiresAt: opts.expiresAt ?? issuedAt + commandTtlS(params, opts.ttlS) * 1000,
      ...params,
      ...opts.extra,
    } as Command;
    this.injectDownlink(nodeTopic(gatewayId, nodeId, 'cmd'), cmd, opts.tags ?? [], opts.note);
    return cmd;
  }

  /** Emits a downlink event and delivers it to the gateway named in the topic. */
  private injectDownlink(topic: string, payload: unknown, tags: string[], note?: string): void {
    this.emit({ topic, payload, direction: 'downlink', publisherId: 'cloud', qos: 1, retain: false, valid: true, tags: ['cmd', ...tags], ...(note === undefined ? {} : { note }) });
    this.schedule(this.now + LATENCY.mqttDown, () => {
      this.deliverCommand(topic, payload);
    });
  }

  /**
   * Delivers a command that arrived from OUTSIDE (e.g. the MQTT sim-gateway received it
   * from the local broker, published by the real API). Routed to the gateway named in the
   * topic; the gateway and node behave exactly as for scenario-issued commands, and their
   * acks/state appear in the event stream. `payload` is the parsed JSON.
   */
  deliverCommand(topic: string, payload: unknown): void {
    const t = parseTopic(topic);
    if (t?.scope !== 'node' || t.kind !== 'cmd') return;
    this.gateways.get(t.gatewayId)?.receiveCommand(topic, payload);
  }

  /**
   * Keeps the cloud seq counter at least `seq` (the API resyncs from State `cmdSeq`); call
   * this when an external API issues commands so scenario-issued ones don't replay.
   */
  observeCommandSeq(nodeId: string, seq: number): void {
    this.cloudSeq.set(nodeId, Math.max(this.cloudSeq.get(nodeId) ?? 0, seq));
  }

  /** Schedules an arbitrary (usually invalid/spoofed) uplink at time `at`. */
  inject(at: number, e: EmitInput): void {
    this.schedule(at, () => this.emit(e));
  }
}

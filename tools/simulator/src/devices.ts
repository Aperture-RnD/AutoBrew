/**
 * Virtual devices: a node (sensors + indicators + alert rules + command handling) and a
 * gateway (BLE relay, offline ring buffer + backfill, command routing, pairing).
 *
 * The behaviour mirrors the firmware contract in firmware/protocol/README.md so the web
 * app and the cloud can be built and tested against realistic traffic before hardware
 * exists:
 *  - node command processing order (§5): forced responder policy -> replay -> capabilities
 *    -> mode -> persist seq -> apply -> re-evaluate rules -> ack with reported state;
 *  - alert rules via the shared reference `computeOutputs`/`evaluateRule` (§5a);
 *  - link loss in manual mode reverts to auto with `link_loss_fallback` (§7);
 *  - gateway pairing windows for `startPairing` (§9);
 *  - offline buffering and oldest-first backfill with original timestamps (architecture §8).
 */
import {
  CHANNEL_KINDS,
  Command,
  CorrelationId,
  FAULTS,
  MAX_BACKFILL_READINGS,
  OUTPUT_KINDS,
  PAIRING_WINDOW_MAX_S,
  WIRE_VERSION,
  checkCommandFreshness,
  checkRuleAgainstCaps,
  computeOutputs,
  isGatewayCommand,
  nodeTopic,
  gatewayStatusTopic,
  parseTopic,
  quantize,
  type Backfill,
  type Capabilities,
  type Channel,
  type ChannelKind,
  type CommandAck,
  type Fault,
  type GatewayStatus,
  type Mode,
  type Output,
  type OutputCap,
  type Reading,
  type RejectReason,
  type ReportedControlState,
  type Rule,
  type State,
  type Telemetry,
} from '@autobrew/shared';
import { toReading, type Signal } from './signals.js';
import { uuidV4, type Rng } from './rng.js';
import type { Simulation } from './simulation.js';

/** BLE / processing latencies (ms) used for realistic but deterministic timing. */
export const LATENCY = {
  /** MQTT broker -> gateway delivery of a command. */
  mqttDown: 60,
  /** Gateway GATT write -> node received. */
  bleWrite: 40,
  /** Node processing + ack notify. */
  nodeAck: 30,
  /** Pairing exchange (scan hit -> bonded). */
  pairing: 2_000,
  /** Gap between consecutive backfill batches while draining. */
  backfillSpacing: 250,
  /** Broker publishes the LWT ~1.5 x keepalive (30 s) after the gateway vanishes. */
  lwt: 45_000,
} as const;

/** Node reverts manual -> auto after this long without a gateway (firmware default). */
export const LINK_LOSS_TIMEOUT_MS = 60_000;
/** Boot pairing window of an unbonded node (AB_PAIRING_BOOT_WINDOW_S). */
export const BOOT_PAIRING_WINDOW_MS = 120_000;
/** Failed pairing attempts before the node locks pairing until reboot. */
export const PAIRING_MAX_FAILURES = 3;

/* ------------------------------------------------------------------------------------ */
/* Node                                                                                 */
/* ------------------------------------------------------------------------------------ */

/** One simulated sensor channel. */
export interface ChannelSpec {
  ch: number;
  kind: ChannelKind;
  /** True physical value over time (before faults and quantization). */
  signal: Signal;
}

/** How a simulated sensor misbehaves during a time window. */
export type SensorFaultMode =
  | 'disconnected' // read fails -> status fault, value null, `sensor_fault`
  | 'out_of_range' // raw reading outside the catalog range -> fault, `sensor_out_of_range`
  | 'stuck' // keeps reporting the last good value (status ok — a silent failure)
  | 'spike'; // in-range but implausible value, reported as ok (UI must not hide it)

/** A sensor fault window on one channel. */
export interface SensorFault {
  ch: number;
  from: number;
  to: number;
  mode: SensorFaultMode;
  /** Raw value for `out_of_range` / `spike`. */
  value?: number;
}

/**
 * How the node's command handler behaves — lets scenarios produce acks, rejections,
 * or silence (timeouts) on demand.
 *  - `normal`: full processing per the firmware contract.
 *  - `silent`: the node never acks (radio drop / firmware hang) -> API shows `timeout`.
 *  - `reject`: the node rejects every command with `reason` (e.g. `busy`).
 *  - `delay`: normal processing, ack delayed by `ms`.
 */
export type ResponderPolicy =
  | { kind: 'normal' }
  | { kind: 'silent' }
  | { kind: 'reject'; reason: RejectReason }
  | { kind: 'delay'; ms: number };

/** Static description of a simulated node. */
export interface NodeSpec {
  nodeId: string;
  /** Owner-facing name used by the mock API (cloud-side setting, never sent by devices). */
  displayName: string;
  channels: ChannelSpec[];
  outputs: OutputCap[];
  rules: Rule[];
  reportIntervalS: number;
  mode?: Mode;
  fw?: string;
  /** Already bonded to its gateway at start (default true). `false` = needs pairing. */
  bonded?: boolean;
  /** Fake label secrets (generated at runtime from the PRNG; never committed). */
  claimCode: string;
  passkey: string;
}

/** Node-side result of handling one command. */
export interface NodeCommandResult {
  /** The ack body, or `null` when the node stays silent. */
  ack: { result: 'applied' | 'rejected'; reason?: RejectReason; reportedState: ReportedControlState } | null;
  /** True if the node must notify a fresh State afterwards. */
  stateChanged: boolean;
  /** Extra ack delay requested by the responder policy. */
  extraDelayMs: number;
}

/** Orders faults the way the u16 bitmask does (deterministic JSON). */
function sortFaults(fs: Iterable<Fault>): Fault[] {
  return [...new Set(fs)].sort((a, b) => FAULTS[a] - FAULTS[b]);
}

/** A simulated nRF52840 sensor node. */
export class VirtualNode {
  readonly spec: NodeSpec;
  readonly caps: Capabilities;
  mode: Mode;
  rules: Rule[];
  outputs: Output[];
  reportIntervalS: number;
  /** Telemetry frame counter (wraps at u32; resets on reboot). */
  frameSeq = 0;
  /** Last ACCEPTED command seq / id (persisted before apply, like NVS on the node). */
  lastCmdSeq = 0;
  lastCmdId: string | null = null;
  /** The ack sent for the last accepted command (re-sent on a duplicate). */
  lastAck: NodeCommandResult['ack'] = null;
  /** BLE link to the gateway is up. */
  linked: boolean;
  /** Holds a bond with its gateway. */
  bonded: boolean;
  /** Boot time (opens the pairing window of an unbonded node). */
  bootAt: number | null = null;
  pairFailures = 0;
  responder: ResponderPolicy = { kind: 'normal' };
  readonly sensorFaults: SensorFault[] = [];
  /** Faults that persist until cleared by a command (e.g. link_loss_fallback). */
  private readonly sticky = new Set<Fault>();
  private lastGood = new Map<number, number>();
  private lastChannels: Channel[] = [];
  private lastFaults: Fault[] = [];

  /** Creates a node in its initial state (auto mode unless `spec.mode` says otherwise). */
  constructor(spec: NodeSpec) {
    this.spec = spec;
    this.caps = {
      channels: spec.channels.map((c) => ({ ch: c.ch, kind: c.kind, unit: CHANNEL_KINDS[c.kind].unit })),
      outputs: spec.outputs.map((o) => ({ id: o.id, kind: o.kind })),
    };
    this.mode = spec.mode ?? 'auto';
    this.rules = spec.rules.map((r) => ({ ...r }));
    this.outputs = spec.outputs.map((o) => ({ id: o.id, kind: o.kind, state: 'off' }));
    this.reportIntervalS = spec.reportIntervalS;
    this.bonded = spec.bonded ?? true;
    this.linked = this.bonded;
  }

  get nodeId(): string {
    return this.spec.nodeId;
  }

  /**
   * Samples every channel at `t`, applying fault windows, then (in auto mode) re-evaluates
   * the alert rules exactly like the firmware does after each sample.
   */
  sample(t: number): { channels: Channel[]; faults: Fault[]; seq: number } {
    const transient = new Set<Fault>();
    const channels: Channel[] = this.spec.channels.map((c) => {
      const kind = CHANNEL_KINDS[c.kind];
      const fault = this.sensorFaults.find((f) => f.ch === c.ch && t >= f.from && t < f.to);
      const base = { ch: c.ch, kind: c.kind, unit: kind.unit };
      if (fault?.mode === 'disconnected') {
        transient.add('sensor_fault');
        return { ...base, value: null, status: 'fault' };
      }
      if (fault?.mode === 'out_of_range') {
        // The node range-checks every raw reading and never reports an implausible
        // value as ok (ADR-0004): fault + flag instead.
        transient.add('sensor_out_of_range');
        return { ...base, value: null, status: 'fault' };
      }
      if (fault?.mode === 'stuck') {
        const v = this.lastGood.get(c.ch) ?? toReading(c.kind, c.signal(t));
        return { ...base, value: v, status: 'ok' };
      }
      const v = fault?.mode === 'spike' ? toReading(c.kind, fault.value ?? kind.max) : toReading(c.kind, c.signal(t));
      if (fault?.mode !== 'spike') this.lastGood.set(c.ch, v);
      return { ...base, value: v, status: 'ok' };
    });
    this.lastChannels = channels;
    this.lastFaults = sortFaults([...transient, ...this.sticky]);
    this.reevaluate();
    this.frameSeq = (this.frameSeq + 1) >>> 0;
    return { channels, faults: this.lastFaults, seq: this.frameSeq };
  }

  /** Re-runs the alert rules on the latest reading (auto mode only; manual holds). */
  private reevaluate(): void {
    if (this.lastChannels.length === 0) return;
    this.outputs = computeOutputs(this.mode, this.caps, this.rules, this.lastChannels, this.outputs);
  }

  /** The node's reported control state (what acks and State messages carry). */
  controlState(): ReportedControlState {
    return {
      mode: this.mode,
      outputs: this.outputs.map((o) => ({ ...o })),
      rules: this.rules.map((r) => ({ ...r })),
      faults: sortFaults([...this.lastFaults, ...this.sticky]),
    };
  }

  /** True while the node accepts a new bond (boot window, not locked by failures). */
  isPairable(t: number): boolean {
    return (
      !this.bonded &&
      this.bootAt !== null &&
      t >= this.bootAt &&
      t < this.bootAt + BOOT_PAIRING_WINDOW_MS &&
      this.pairFailures < PAIRING_MAX_FAILURES
    );
  }

  /** Power-cycles the node: opens the boot pairing window, resets the frame counter. */
  powerCycle(t: number): void {
    this.bootAt = t;
    this.pairFailures = 0;
    this.frameSeq = 0;
  }

  /** Called by the link-loss timer: manual mode reverts to auto so alerts can't stay silenced. */
  linkLossFallback(): void {
    if (this.mode !== 'manual') return;
    this.mode = 'auto';
    this.sticky.add('link_loss_fallback');
    this.reevaluate();
  }

  /**
   * Handles a command that the gateway wrote over BLE, following the firmware's command
   * processing order (firmware/protocol/README.md §5). The gateway has already checked
   * schema, topic/body node IDs, freshness and routing, so the node only sees commands
   * addressed to it; it still re-validates everything it can (Zero Trust).
   */
  handleCommand(cmd: Command): NodeCommandResult {
    const none = { stateChanged: false, extraDelayMs: 0 };
    const reject = (reason: RejectReason): NodeCommandResult => ({
      ...none,
      ack: { result: 'rejected', reason, reportedState: this.controlState() },
    });

    // Scenario-controlled responder behaviour (silence = timeout, forced rejection, delay).
    if (this.responder.kind === 'silent') return { ...none, ack: null };
    if (this.responder.kind === 'reject') return reject(this.responder.reason);
    const extraDelayMs = this.responder.kind === 'delay' ? this.responder.ms : 0;

    // Gateway-executed commands never reach a node on air; a node receiving one rejects it.
    if (isGatewayCommand(cmd.type)) return reject('unsupported');

    // Replay check (ab_cmd_replay_check): NEW / DUPLICATE (re-send previous ack) / STALE.
    if (cmd.seq <= this.lastCmdSeq) {
      if (cmd.seq === this.lastCmdSeq && cmd.cmdId === this.lastCmdId && this.lastAck) {
        return { ack: this.lastAck, stateChanged: false, extraDelayMs };
      }
      return reject('replay');
    }

    // Capability checks need the node's own caps.
    if (cmd.type === 'setOutput') {
      const cap = this.caps.outputs.find((o) => o.id === cmd.output);
      if (!cap) return reject('unsupported');
      if (cmd.level !== undefined && !OUTPUT_KINDS[cap.kind].supportsLevel) return reject('unsupported');
      // Mode check: manual override only in manual mode (explicit beats a silent switch).
      if (this.mode !== 'manual') return reject('wrong_mode');
    }
    if (cmd.type === 'setRule') {
      const issues = checkRuleAgainstCaps(cmd.rule, this.caps);
      if (issues.some((i) => i.path[0] === 'ch' || i.path[0] === 'output')) return reject('unsupported');
      if (issues.length > 0) return reject('out_of_range');
    }

    // Persist seq/id BEFORE applying so a reboot mid-apply can never run it twice.
    this.lastCmdSeq = cmd.seq;
    this.lastCmdId = cmd.cmdId;

    let stateChanged = true;
    switch (cmd.type) {
      case 'setMode':
        // Leaving manual clears the link-loss marker: the owner has seen and acted.
        if (cmd.mode === 'auto') this.sticky.delete('link_loss_fallback');
        this.mode = cmd.mode;
        break;
      case 'setOutput':
        this.outputs = this.outputs.map((o) =>
          o.id !== cmd.output
            ? o
            : cmd.state === 'on' && cmd.level !== undefined
              ? { id: o.id, kind: o.kind, state: 'on', level: cmd.level }
              : { id: o.id, kind: o.kind, state: cmd.state },
        );
        break;
      case 'setRule':
        this.rules = [...this.rules.filter((r) => r.output !== cmd.rule.output), { ...cmd.rule }].sort(
          (a, b) => a.output - b.output,
        );
        break;
      case 'setReportInterval':
        this.reportIntervalS = cmd.intervalS;
        break;
      case 'identify':
        stateChanged = false; // blinks the status LED; no reported-state change
        break;
      case 'requestState':
        break; // State notify is the whole point
      case 'startPairing':
        break; // unreachable (handled above)
    }
    // Alert rules are re-evaluated immediately so the ack shows the resulting indicators.
    this.reevaluate();
    const ack: NodeCommandResult['ack'] = { result: 'applied', reportedState: this.controlState() };
    this.lastAck = ack;
    return { ack, stateChanged, extraDelayMs };
  }
}

/* ------------------------------------------------------------------------------------ */
/* Gateway                                                                              */
/* ------------------------------------------------------------------------------------ */

/** What a scenario hook may do with a message the gateway is about to publish. */
export type PublishPlan = number[];

/**
 * Hook to perturb delivery (QoS 1 duplicates, out-of-order delivery): returns the list of
 * delays (ms) at which copies are published; `[0]` = normal, `[0, 900]` = duplicate,
 * `[40_000]` = delayed past the next message, `[]` = lost.
 */
export type PublishFilter = (kind: 'telemetry' | 'state' | 'backfill' | 'cmd/ack', payload: unknown, nodeId: string) => PublishPlan;

/** Options for a simulated gateway. */
export interface GatewayOptions {
  gatewayId: string;
  fw?: string;
  /** Max readings held in the offline ring buffer (all nodes). Default 10 000. */
  bufferCapacity?: number;
}

interface PairingSession {
  nodeId: string;
  cmd: Extract<Command, { type: 'startPairing' }>;
  until: number;
}

/** A simulated ESP32-S3 gateway. */
export class VirtualGateway {
  readonly gatewayId: string;
  readonly fw: string;
  readonly bufferCapacity: number;
  /** MQTT session up. */
  online = true;
  readonly nodes = new Map<string, VirtualNode>();
  publishFilter: PublishFilter | null = null;
  private readonly buffer: { nodeId: string; reading: Reading }[] = [];
  private readonly dropped = new Map<string, number>();
  private readonly queuedCommands: { topic: string; payload: unknown }[] = [];
  private pairing: PairingSession | null = null;
  private readonly rng: Rng;

  /** Creates a gateway attached to `sim` (devices are wired up by {@link Simulation}). */
  constructor(
    private readonly sim: Simulation,
    opts: GatewayOptions,
  ) {
    this.gatewayId = opts.gatewayId;
    this.fw = opts.fw ?? '0.1.0';
    this.bufferCapacity = opts.bufferCapacity ?? 10_000;
    this.rng = sim.rng.fork(`gw:${opts.gatewayId}`);
  }

  /** Readings currently waiting in the offline buffer. */
  get buffered(): number {
    return this.buffer.length;
  }

  /** Adds a node and starts its sampling loop. */
  attach(node: VirtualNode, firstSampleAt: number): void {
    this.nodes.set(node.nodeId, node);
    const ble = this.rng.fork(`ble:${node.nodeId}`);
    // The node samples on its own clock; the gateway only sees it if bonded + linked.
    this.sim.every(firstSampleAt, () => node.reportIntervalS * 1000, (t) => {
      const s = node.sample(t);
      if (!node.bonded || !node.linked) return;
      const ageMs = ble.int(20, 400); // sampling -> notify -> gateway receive
      this.sim.schedule(t + ageMs, (rxTs) => {
        this.onReading(node, { seq: s.seq, ts: t, rxTs, mode: node.mode, channels: s.channels, outputs: node.outputs.map((o) => ({ ...o })), faults: s.faults });
      });
    });
  }

  /** A reading arrived over BLE: publish live, or buffer while the cloud link is down. */
  private onReading(node: VirtualNode, r: Reading): void {
    if (this.online) {
      const msg: Telemetry = { v: WIRE_VERSION, gatewayId: this.gatewayId, nodeId: node.nodeId, ...r };
      this.publish('telemetry', node.nodeId, msg, ['live']);
      return;
    }
    // Ring buffer: drop the OLDEST record when full and count it honestly per node.
    if (this.buffer.length >= this.bufferCapacity) {
      const old = this.buffer.shift();
      if (old) this.dropped.set(old.nodeId, (this.dropped.get(old.nodeId) ?? 0) + 1);
    }
    this.buffer.push({ nodeId: node.nodeId, reading: r });
  }

  /** Publishes a node-scoped uplink, honouring the scenario's delivery perturbation hook. */
  private publish(kind: 'telemetry' | 'state' | 'backfill' | 'cmd/ack', nodeId: string, payload: unknown, tags: string[]): void {
    const plan = this.publishFilter?.(kind, payload, nodeId) ?? [0];
    plan.forEach((delay, i) => {
      const extraTags = i > 0 ? ['qos1-duplicate'] : delay > 0 ? ['out-of-order'] : [];
      const emit = (): void => {
        this.sim.emit({
          topic: nodeTopic(this.gatewayId, nodeId, kind),
          payload: structuredClone(payload),
          direction: 'uplink',
          publisherId: this.gatewayId,
          qos: 1,
          retain: false,
          valid: true,
          tags: [...tags, ...extraTags],
        });
      };
      if (delay === 0) emit();
      else this.sim.schedule(this.sim.now + delay, emit);
    });
  }

  /** Publishes the node's full State snapshot (on connect, control change, requestState). */
  publishState(node: VirtualNode): void {
    if (!this.online || !node.bonded || !node.linked) return;
    const cs = node.controlState();
    const msg: State = {
      v: WIRE_VERSION,
      gatewayId: this.gatewayId,
      nodeId: node.nodeId,
      ts: this.sim.now,
      fw: node.spec.fw ?? '0.1.0',
      proto: 1,
      caps: node.caps,
      mode: cs.mode,
      outputs: cs.outputs,
      rules: cs.rules,
      faults: cs.faults,
      reportIntervalS: node.reportIntervalS,
      cmdSeq: node.lastCmdSeq,
    };
    this.publish('state', node.nodeId, msg, []);
  }

  /** Publishes the retained presence message (`online: true`). */
  publishStatus(): void {
    const msg: GatewayStatus = {
      v: WIRE_VERSION,
      gatewayId: this.gatewayId,
      online: true,
      ts: this.sim.now,
      fw: this.fw,
      buffered: this.buffer.length,
      nodes: [...this.nodes.values()].filter((n) => n.bonded && n.linked).map((n) => n.nodeId),
    };
    this.sim.emit({ topic: gatewayStatusTopic(this.gatewayId), payload: msg, direction: 'uplink', publisherId: this.gatewayId, qos: 1, retain: true, valid: true, tags: ['status'] });
  }

  /** Initial connect: presence + State for every linked node. */
  connect(): void {
    this.online = true;
    this.publishStatus();
    for (const n of this.nodes.values()) this.publishState(n);
  }

  /** The cloud link drops (Wi-Fi/MQTT outage). The broker publishes the LWT later. */
  disconnect(): void {
    if (!this.online) return;
    this.online = false;
    this.sim.schedule(this.sim.now + LATENCY.lwt, () => {
      if (this.online) return; // reconnected before the broker noticed
      const lwt: GatewayStatus = { v: WIRE_VERSION, gatewayId: this.gatewayId, online: false };
      this.sim.emit({ topic: gatewayStatusTopic(this.gatewayId), payload: lwt, direction: 'uplink', publisherId: this.gatewayId, qos: 1, retain: true, valid: true, tags: ['status', 'lwt'], note: 'Last Will published by the broker' });
    });
  }

  /**
   * The cloud link is back: presence, fresh State (so LATEST is current), queued commands
   * (QoS 1 persistent session), then drain the buffer oldest-first as backfill batches of
   * <= 50 readings per node with ORIGINAL timestamps and the `dropped` count.
   */
  reconnect(): void {
    if (this.online) return;
    this.connect();
    const queued = this.queuedCommands.splice(0);
    for (const q of queued) this.receiveCommand(q.topic, q.payload);
    const byNode = new Map<string, Reading[]>();
    for (const b of this.buffer.splice(0)) byNode.set(b.nodeId, [...(byNode.get(b.nodeId) ?? []), b.reading]);
    let slot = 0;
    for (const [nodeId, readings] of byNode) {
      for (let i = 0; i < readings.length; i += MAX_BACKFILL_READINGS) {
        const first = i === 0;
        const batch: Backfill = {
          v: WIRE_VERSION,
          gatewayId: this.gatewayId,
          nodeId,
          batchId: uuidV4(this.rng),
          dropped: first ? (this.dropped.get(nodeId) ?? 0) : 0,
          readings: readings.slice(i, i + MAX_BACKFILL_READINGS),
        };
        if (first) this.dropped.delete(nodeId);
        this.sim.schedule(this.sim.now + 1_000 + slot * LATENCY.backfillSpacing, () => {
          this.publish('backfill', nodeId, batch, ['backfill']);
        });
        slot++;
      }
    }
  }

  /** The BLE link to `node` drops / comes back. */
  setNodeLink(node: VirtualNode, up: boolean): void {
    if (node.linked === up) return;
    node.linked = up;
    if (!up) {
      const since = this.sim.now;
      this.sim.schedule(since + LINK_LOSS_TIMEOUT_MS, () => {
        if (!node.linked) node.linkLossFallback();
      });
      this.publishStatus();
      return;
    }
    // Gateway reads Caps + State on every (re)connect.
    this.publishStatus();
    this.publishState(node);
  }

  /** Emits a gateway-originated ack. */
  private gatewayAck(nodeId: string, cmdId: string, seq: number, result: 'applied' | 'rejected', reason?: RejectReason): void {
    const ack: CommandAck = {
      v: WIRE_VERSION,
      origin: 'gateway',
      gatewayId: this.gatewayId,
      nodeId,
      cmdId,
      seq,
      ts: this.sim.now,
      result,
      ...(reason === undefined ? {} : { reason: reason as 'invalid' }),
    };
    this.publish('cmd/ack', nodeId, ack, ['gateway-ack']);
  }

  /**
   * Command routing (architecture §7, Zero Trust): a command is accepted only on this
   * gateway's own `.../node/{nodeId}/cmd` topic, must pass the shared schema, must name
   * the same node in topic and body, and must still be fresh. Gateway-executed commands
   * (`startPairing`) are handled here; node commands go ONLY to the bonded BLE connection
   * of that node, never to any other node.
   */
  receiveCommand(topic: string, payload: unknown): void {
    const t = parseTopic(topic);
    if (t?.scope !== 'node' || t.kind !== 'cmd' || t.gatewayId !== this.gatewayId) return; // not ours: broker wouldn't deliver it
    if (!this.online) {
      this.queuedCommands.push({ topic, payload }); // persistent session: delivered on reconnect
      return;
    }
    const parsed = Command.safeParse(payload);
    if (!parsed.success) {
      // Ack `invalid` only if the envelope still identifies the command; otherwise drop.
      const p = (payload ?? {}) as Record<string, unknown>;
      const seq = p['seq'];
      if (CorrelationId.safeParse(p['cmdId']).success && Number.isInteger(seq) && (seq as number) >= 1 && (seq as number) <= 4_294_967_295) {
        this.gatewayAck(t.nodeId, p['cmdId'] as string, seq as number, 'rejected', 'invalid');
      }
      return;
    }
    const cmd = parsed.data;
    if (cmd.nodeId !== t.nodeId) {
      this.gatewayAck(t.nodeId, cmd.cmdId, cmd.seq, 'rejected', 'invalid');
      return;
    }
    const fresh = checkCommandFreshness(cmd, this.sim.now);
    if (!fresh.ok) {
      this.gatewayAck(t.nodeId, cmd.cmdId, cmd.seq, 'rejected', fresh.reason === 'expired' ? 'expired' : 'invalid');
      return;
    }
    if (cmd.type === 'startPairing') {
      this.startPairing(cmd, fresh.remainingMs);
      return;
    }
    const node = this.nodes.get(cmd.nodeId);
    if (!node?.bonded || !node.linked) {
      this.gatewayAck(cmd.nodeId, cmd.cmdId, cmd.seq, 'rejected', 'node_unreachable');
      return;
    }
    // GATT write to exactly this node; the node acks over its Ack characteristic.
    this.sim.schedule(this.sim.now + LATENCY.bleWrite, () => {
      const res = node.handleCommand(cmd);
      if (!res.ack) return; // silent node -> the API reports a timeout
      const ackBody = res.ack;
      this.sim.schedule(this.sim.now + LATENCY.nodeAck + res.extraDelayMs, () => {
        if (!this.online || !node.linked) return; // ack lost with the link; API times out
        const ack: CommandAck = {
          v: WIRE_VERSION,
          origin: 'node',
          gatewayId: this.gatewayId,
          nodeId: node.nodeId,
          cmdId: cmd.cmdId,
          seq: cmd.seq,
          ts: this.sim.now,
          ...ackBody,
        };
        this.publish('cmd/ack', node.nodeId, ack, ['node-ack']);
        if (res.stateChanged) this.publishState(node);
      });
    });
  }

  /**
   * Gateway pairing window (firmware/protocol/README.md §9): scan once per second for the
   * node's pairable advertisement, bond with the owner-supplied passkey, ack the result.
   * The passkey is compared and then dropped; it is never logged or emitted by the gateway.
   */
  private startPairing(cmd: Extract<Command, { type: 'startPairing' }>, remainingMs: number): void {
    const node = this.nodes.get(cmd.nodeId);
    if (node?.bonded) {
      this.gatewayAck(cmd.nodeId, cmd.cmdId, cmd.seq, 'applied'); // idempotent
      return;
    }
    if (this.pairing) {
      this.gatewayAck(cmd.nodeId, cmd.cmdId, cmd.seq, 'rejected', 'busy');
      return;
    }
    const windowMs = Math.min(cmd.windowS, PAIRING_WINDOW_MAX_S) * 1000;
    this.pairing = { nodeId: cmd.nodeId, cmd, until: this.sim.now + Math.min(windowMs, remainingMs) };
    const scan = (t: number): void => {
      const s = this.pairing;
      if (s?.cmd.cmdId !== cmd.cmdId) return;
      if (node?.isPairable(t)) {
        this.sim.schedule(t + LATENCY.pairing, () => {
          this.pairing = null;
          if (s.cmd.passkey === node.spec.passkey) {
            node.bonded = true;
            node.linked = true;
            this.gatewayAck(cmd.nodeId, cmd.cmdId, cmd.seq, 'applied');
            this.publishStatus();
            this.publishState(node);
          } else {
            node.pairFailures++;
            this.gatewayAck(cmd.nodeId, cmd.cmdId, cmd.seq, 'rejected', 'pairing_failed');
          }
        });
        return;
      }
      if (t + 1_000 >= s.until) {
        this.sim.schedule(s.until, () => {
          if (this.pairing?.cmd.cmdId !== cmd.cmdId) return;
          this.pairing = null;
          this.gatewayAck(cmd.nodeId, cmd.cmdId, cmd.seq, 'rejected', 'node_unreachable');
        });
        return;
      }
      this.sim.schedule(t + 1_000, scan);
    };
    scan(this.sim.now);
  }
}

/** Rounds a value for a spike/out-of-range fault description (helper for scenarios). */
export function q(v: number): number {
  return quantize(v);
}

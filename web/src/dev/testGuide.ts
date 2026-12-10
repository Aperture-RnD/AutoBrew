/**
 * Plain-English test guide for the Testing Tools panel: the simulator scenarios a grader or
 * new tester is most likely to want, what to look for in each, and the points on each
 * scenario's timeline that show the situation before, during and after its event.
 *
 * Times are offsets into the scenario and match the timelines in
 * tools/simulator/src/scenarios/library.ts (e.g. the out-of-range fridge failure starts at
 * 30 min and is fixed by 2.5 h, so "during" is 100 min and "after" is 175 min).
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** One point on a scenario's timeline that the panel can jump to. */
export interface GuideMoment {
  readonly label: string;
  readonly atMs: number;
}

/** One guided situation in the panel. */
export interface GuideItem {
  /** Simulator scenario name (must exist in the simulator library). */
  readonly scenario: string;
  /** Short button label. */
  readonly title: string;
  /** What the tester should look at or try. */
  readonly lookFor: string;
  /** Jump points; the first is where the scenario starts when picked. */
  readonly moments: readonly GuideMoment[];
}

export const TEST_GUIDE: readonly GuideItem[] = [
  {
    scenario: "normal-ale-fermentation",
    title: "Normal fermentation",
    lookFor:
      "Both fermenters show live readings with their LEDs off. Open a node's details for its history charts. Try switching Fermenter A to Manual and turning an indicator on: Fermenter B does not change.",
    moments: [
      { label: "Day 1", atMs: 6 * HOUR },
      { label: "Day 3", atMs: 3 * DAY },
      { label: "Day 6", atMs: 6 * DAY },
    ],
  },
  {
    scenario: "out-of-range-alert",
    title: "Temperature goes out of range",
    lookFor:
      "Fermenter A warms past its alert limit. During the problem its LED and buzzer turn on by themselves (automatic mode) and its details page shows a yellow alert. After it cools down they turn off again.",
    moments: [
      { label: "Before", atMs: 20 * MIN },
      { label: "During", atMs: 100 * MIN },
      { label: "After", atMs: 175 * MIN },
    ],
  },
  {
    scenario: "sensor-disconnect-reconnect",
    title: "Temperature sensor unplugged",
    lookFor:
      "Fermenter A's temperature shows “No reading (sensor fault)” in red and its LED turns on, so a broken sensor is never mistaken for a good reading. The chart shows the gap.",
    moments: [
      { label: "Before", atMs: 20 * MIN },
      { label: "During", atMs: 40 * MIN },
      { label: "After", atMs: 60 * MIN },
    ],
  },
  {
    scenario: "gateway-outage-backfill",
    title: "Gateway loses internet (offline recovery)",
    lookFor:
      "During the outage the gateway shows as offline and the readings stop updating. After it reconnects, open a node's details: the readings saved during the outage appear as a dashed “Recovered after outage” line with their original times.",
    moments: [
      { label: "Before", atMs: 10 * MIN },
      { label: "During", atMs: 20 * MIN },
      { label: "After", atMs: 35 * MIN },
    ],
  },
  {
    scenario: "node-offline-then-back",
    title: "Fermenter B loses Bluetooth",
    lookFor:
      "Fermenter B goes stale and then offline while Fermenter A keeps working. When B comes back it has returned to automatic mode on its own.",
    moments: [
      { label: "Before", atMs: 5 * MIN },
      { label: "During", atMs: 18 * MIN },
      { label: "After", atMs: 35 * MIN },
    ],
  },
  {
    scenario: "stalled-fermentation",
    title: "Stalled fermentation",
    lookFor:
      "Fermenter A's gravity stops dropping and its airlock activity dies away, while Fermenter B keeps fermenting. Compare their history charts.",
    moments: [
      { label: "Day 1", atMs: 1 * DAY },
      { label: "Day 3", atMs: 3 * DAY },
      { label: "Day 5", atMs: 5 * DAY },
    ],
  },
  {
    scenario: "command-ack",
    title: "Commands confirmed by the node",
    lookFor:
      "Open Fermenter A's details and look at Recent commands: each command shows what the node reported back, not what the app assumed.",
    moments: [{ label: "After the commands", atMs: 10 * MIN }],
  },
  {
    scenario: "command-reject",
    title: "Commands the node refuses",
    lookFor:
      "Open Fermenter A's details and look at Recent commands: each refused command has a clear reason, such as the node being in the wrong mode or a value out of range.",
    moments: [{ label: "After the commands", atMs: 12 * MIN }],
  },
  {
    scenario: "command-timeout",
    title: "Command with no reply",
    lookFor:
      "Open Fermenter A's details and look at Recent commands: a command the node never answered is shown as timed out instead of being assumed to work.",
    moments: [{ label: "After the commands", atMs: 9 * MIN }],
  },
];

/** Labels for the simulated server problems (the mock API's fault switch). */
export const FAULT_LABELS = {
  none: "No problem (normal)",
  unavailable: "Server error (data can't be loaded)",
  offline: "No internet connection",
  malformed: "Server sends bad data",
} as const;

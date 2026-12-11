import type { Channel, Rule } from "@autobrew/shared";
import { describe, expect, it } from "vitest";
import { safeNextPath } from "../auth/RequireAuth";
import {
  channelName,
  deriveAlerts,
  describeRule,
  isRuleBreached,
  labelExample,
  visibleChannels,
} from "./nodeView";

const band: Rule = {
  output: 0,
  ch: 0,
  trigger: "outside",
  low: 17.5,
  high: 21,
  hysteresis: 0.3,
  enabled: true,
};
const temp = (value: number | null): Channel =>
  value === null
    ? { ch: 0, kind: "temperature", unit: "degC", value: null, status: "fault" }
    : { ch: 0, kind: "temperature", unit: "degC", value, status: "ok" };
const fmt = (_k: string, v: number) => v.toFixed(1);

describe("rules", () => {
  it("detects breaches on the watched side only", () => {
    expect(isRuleBreached(band, 21.1)).toBe(true);
    expect(isRuleBreached(band, 17.4)).toBe(true);
    expect(isRuleBreached(band, 19)).toBe(false);
    expect(isRuleBreached({ ...band, trigger: "above", low: null }, 10)).toBe(false);
  });

  it("describes a rule without actuator language", () => {
    const text = describeRule(band, (v) => `${String(v)} °C`);
    expect(text).toContain("17.5 °C to 21 °C");
    expect(text).not.toMatch(/heat|cool|pump|valve/i);
  });
});

describe("deriveAlerts", () => {
  it("reports a faulted channel and never treats it as in range", () => {
    const alerts = deriveAlerts({
      channels: [temp(null)],
      faults: ["sensor_fault"],
      rules: [band],
      mode: "auto",
      settings: null,
      format: fmt,
    });
    expect(alerts.map((a) => a.id)).toEqual(["ch-0-fault"]);
  });

  it("flags out-of-band readings", () => {
    const alerts = deriveAlerts({
      channels: [temp(23.1)],
      faults: [],
      rules: [band],
      mode: "auto",
      settings: null,
      format: fmt,
    });
    expect(alerts[0]?.message).toMatch(/above your alert range: 23.1/);
  });

  it("makes manual mode and disabled rules prominent (alert-suppression mitigation)", () => {
    const alerts = deriveAlerts({
      channels: [temp(19)],
      faults: [],
      rules: [{ ...band, enabled: false }],
      mode: "manual",
      settings: null,
      format: fmt,
    });
    expect(alerts.map((a) => a.id)).toEqual(["mode-manual", "rules-disabled"]);
  });
});

describe("hidden channels (no sensor fitted)", () => {
  it("drops hidden channels from the visible list", () => {
    const chs = [temp(null), { ...temp(19), ch: 1 }];
    expect(visibleChannels(chs, [0]).map((c) => c.ch)).toEqual([1]);
    expect(visibleChannels(chs, undefined)).toHaveLength(2);
  });

  it("raises no fault, sensor_fault or disabled-rule alert for a hidden channel", () => {
    const alerts = deriveAlerts({
      channels: [temp(null)],
      faults: ["sensor_fault"],
      rules: [{ ...band, enabled: false }],
      mode: "auto",
      settings: null,
      format: fmt,
      hiddenChannels: [0],
    });
    expect(alerts).toEqual([]);
  });

  it("still reports faults on channels that are not hidden", () => {
    const alerts = deriveAlerts({
      channels: [temp(null), { ...temp(null), ch: 1 }],
      faults: ["sensor_fault"],
      rules: null,
      mode: "auto",
      settings: null,
      format: fmt,
      hiddenChannels: [0],
    });
    expect(alerts.map((a) => a.id)).toEqual(["ch-1-fault"]);
  });
});

describe("channel names", () => {
  const mixed = [
    { ch: 0, kind: "temperature" as const },
    { ch: 1, kind: "humidity" as const },
    { ch: 2, kind: "temperature" as const },
  ];

  it("numbers channels of the same kind so their tiles differ", () => {
    expect(channelName(null, 0, "temperature", mixed)).toBe("Temperature 1");
    expect(channelName(null, 2, "temperature", mixed)).toBe("Temperature 2");
    expect(channelName(null, 1, "humidity", mixed)).toBe("Relative humidity");
  });

  it("keeps the plain catalog name when a kind appears once", () => {
    expect(channelName(null, 0, "temperature", [{ ch: 0, kind: "temperature" }])).toBe(
      "Temperature",
    );
  });

  it("prefers the owner's label", () => {
    const settings = { channelLabels: [{ ch: 2, label: "Room" }] };
    expect(channelName(settings, 2, "temperature", mixed)).toBe("Room");
    expect(channelName(settings, 0, "temperature", mixed)).toBe("Temperature 1");
  });

  it("names each same-kind channel in out-of-range alerts", () => {
    const alerts = deriveAlerts({
      channels: [temp(25), { ...temp(10), ch: 1 }],
      faults: null,
      rules: [band, { ...band, output: 1, ch: 1 }],
      mode: "auto",
      settings: null,
      format: fmt,
    });
    const text = alerts.map((a) => a.message).join("\n");
    expect(text).toContain("Temperature 1 is above");
    expect(text).toContain("Temperature 2 is below");
  });

  it("gives same-kind channels different label hints", () => {
    expect(labelExample(0, "temperature", mixed)).not.toBe(labelExample(2, "temperature", mixed));
  });
});

describe("safeNextPath", () => {
  it("only allows same-app relative paths", () => {
    expect(safeNextPath("/nodes/n-1")).toBe("/nodes/n-1");
    for (const bad of [
      null,
      "https://evil.test",
      "//evil.test",
      "/\\evil.test",
      "javascript:alert(1)",
      "/a\nb",
    ]) {
      expect(safeNextPath(bad)).toBe("/dashboard");
    }
  });
});

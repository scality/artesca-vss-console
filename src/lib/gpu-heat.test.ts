import { describe, it, expect } from "vitest";
import {
  gpuHeat,
  worstGpuHeat,
  WARM_C,
  HOT_C,
  CRITICAL_C,
  THROTTLE_RATIO,
  REASON,
} from "./gpu-heat";

const MAX = 2422; // the showroom card's full SM clock, DCGM 2026-12-04

describe("gpuHeat thresholds", () => {
  it("pins the constants", () => {
    expect([WARM_C, HOT_C, CRITICAL_C, THROTTLE_RATIO]).toEqual([70, 85, 95, 0.9]);
  });

  it.each([
    [0, "ok", "cool"],
    [54, "ok", "cool"],
    [69.9, "ok", "cool"],
    [70, "warn", "warm"],
    [74, "warn", "warm"],
    [84.9, "warn", "warm"],
    [94.9, "warn", "hot"],
    [95, "fail", "overheating"],
    [101, "fail", "overheating"],
  ])("%s °C at full clock → %s (%s)", (tempC, health, state) => {
    const h = gpuHeat({ tempC, smClockMHz: MAX, smClockMaxMHz: MAX });
    expect([h.health, h.state]).toEqual([health, state]);
  });

  it("85 °C at full clock is hot, not throttled", () => {
    expect(gpuHeat({ tempC: 85, smClockMHz: MAX, smClockMaxMHz: MAX })).toEqual({
      health: "warn",
      state: "hot",
      detail: "hot",
    });
  });

  it("85 °C at 1,260 MHz is throttled (heat), a warning", () => {
    expect(gpuHeat({ tempC: 85, smClockMHz: 1260, smClockMaxMHz: MAX })).toEqual({
      health: "warn",
      state: "throttled",
      detail: "throttled to 1,260 MHz (heat)",
    });
  });

  it("84 °C at a low clock is only warm: below T.Limit the clock is not read as heat", () => {
    expect(gpuHeat({ tempC: 84, smClockMHz: 1260, smClockMaxMHz: MAX }).state).toBe("warm");
  });

  it("the throttle ratio boundary: strictly below 90 % of the max", () => {
    const at = MAX * THROTTLE_RATIO; // 2179.8
    expect(gpuHeat({ tempC: 90, smClockMHz: at, smClockMaxMHz: MAX }).state).toBe("hot");
    expect(gpuHeat({ tempC: 90, smClockMHz: at - 1, smClockMaxMHz: MAX }).state).toBe("throttled");
    // A power cap alone held the card at 2,212 MHz: not heat.
    expect(gpuHeat({ tempC: 90, smClockMHz: 2212, smClockMaxMHz: MAX }).state).toBe("hot");
  });

  it("hot with no clock data is hot, never throttled or critical", () => {
    for (const g of [
      { tempC: 90 },
      { tempC: 90, smClockMHz: null, smClockMaxMHz: null },
      { tempC: 90, smClockMHz: 1260, smClockMaxMHz: null },
      { tempC: 90, smClockMHz: 0, smClockMaxMHz: MAX },
    ]) {
      expect(gpuHeat(g)).toEqual({ health: "warn", state: "hot", detail: "hot" });
    }
  });

  it("the 95 °C limit wins over a throttled clock", () => {
    expect(gpuHeat({ tempC: 95, smClockMHz: 1100, smClockMaxMHz: MAX }).health).toBe("fail");
  });
});

describe("gpuHeat with clock-event reasons", () => {
  it.each([
    ["HW_SLOWDOWN", REASON.HW_SLOWDOWN],
    ["HW_THERMAL", REASON.HW_THERMAL],
    ["HW_POWER_BRAKE", REASON.HW_POWER_BRAKE],
    ["HW_SLOWDOWN|HW_THERMAL", REASON.HW_SLOWDOWN | REASON.HW_THERMAL],
  ])("%s is red whatever the temperature", (_, bits) => {
    expect(gpuHeat({ tempC: 60, clockEventReasons: bits })).toEqual({
      health: "fail",
      state: "hw_slowdown",
      detail: "hardware slowdown",
    });
  });

  it("SW thermal slowdown is throttled (heat), even below 85 °C", () => {
    expect(
      gpuHeat({ tempC: 83, smClockMHz: 1882, smClockMaxMHz: MAX, clockEventReasons: REASON.SW_THERMAL }),
    ).toEqual({ health: "warn", state: "throttled", detail: "throttled to 1,882 MHz (heat)" });
    expect(gpuHeat({ tempC: 88, clockEventReasons: REASON.SW_THERMAL }).detail).toBe("throttled (heat)");
  });

  it("when reasons are known, a low clock from a power cap is not called heat", () => {
    expect(
      gpuHeat({ tempC: 90, smClockMHz: 1500, smClockMaxMHz: MAX, clockEventReasons: REASON.SW_POWER_CAP }).state,
    ).toBe("hot");
  });

  it("reasons 0 under 70 °C are ok", () => {
    expect(gpuHeat({ tempC: 54, clockEventReasons: 0 }).health).toBe("ok");
  });
});

describe("worstGpuHeat", () => {
  it("is null for no cards", () => {
    expect(worstGpuHeat([])).toBeNull();
  });

  it("picks the worst health, then the hottest card", () => {
    const cool = { tempC: 50 };
    const throttled = { tempC: 86, smClockMHz: 1200, smClockMaxMHz: MAX };
    const hotter = { tempC: 92, smClockMHz: MAX, smClockMaxMHz: MAX };
    expect(worstGpuHeat([cool, throttled])?.gpu).toBe(throttled);
    expect(worstGpuHeat([throttled, hotter])?.gpu).toBe(hotter);
    expect(worstGpuHeat([hotter, { tempC: 40, clockEventReasons: REASON.HW_THERMAL }])?.health).toBe("fail");
  });
});

describe("the wording never names a workload", () => {
  it("no detail mentions LLM", () => {
    const cases = [
      { tempC: 50 },
      { tempC: 75 },
      { tempC: 88 },
      { tempC: 88, smClockMHz: 1200, smClockMaxMHz: MAX },
      { tempC: 99 },
      { tempC: 60, clockEventReasons: REASON.HW_THERMAL },
    ];
    for (const c of cases) expect(gpuHeat(c).detail).not.toMatch(/llm/i);
  });
});

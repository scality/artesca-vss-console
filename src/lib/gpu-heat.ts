// GPU heat signal — the one place that turns a card's temperature, SM clock and
// (when the exporter emits them) clock-event reasons into ok / warn / fail.
// Client-safe and pure: the Overview health banner, the kiosk hero and the GPU
// card all read it, so they cannot disagree.
//
// Why a hot card is not "critical": a passively cooled server card (the
// showroom's RTX PRO 6000 Blackwell Server Edition) runs at 85–93 °C under
// sustained load, and the driver lowers its clock to protect it — a software
// thermal slowdown. Measured on the showroom box 2026-12-03/04: T.Limit sits at
// about 85 °C core (nvidia-smi T.Limit margin 0 at 85 °C, +2 at 83 °C, −3 at
// 88 °C, −5 at 90 °C); SW thermal slowdown engages at about 88 °C; the 7-day
// maximum was 93 °C; the HW thermal slowdown counter stayed at 0 µs while SW
// thermal slowdown had accumulated 385,245 s; the SM clock fell to
// 1,050–1,860 MHz while hot, against 2,422 MHz at full speed. That is the card
// managing itself, so it is a warning, not a failure.

export type GpuHealth = "ok" | "warn" | "fail";

export type GpuHeatState =
  | "cool"
  | "warm"
  | "hot"
  | "throttled"
  | "overheating"
  | "hw_slowdown";

/** Below this the card is "cool"; from here to HOT_C it is "warm", still ok:
 *  the showroom card runs the VLM at 75-80 °C, below T.Limit. */
export const WARM_C = 70;
/** T.Limit on the showroom card (margin 0 at 85 °C): from here the driver may
 *  lower the clock to protect the card. */
export const HOT_C = 85;
/** Red from here. Two degrees past the 7-day maximum the card reached while
 *  the driver held it with SW slowdown alone (93 °C, HW slowdown 0 µs), and
 *  10 °C past T.Limit: a card this hot is no longer being held by its own
 *  clock control. The card's reported shutdown margin (T.Limit −5, about
 *  90 °C core) cannot serve: it ran at 90–93 °C without shutting down. */
export const CRITICAL_C = 95;
/** An SM clock below this fraction of the card's reference maximum counts as
 *  lowered. 0.9 of 2,422 MHz = 2,180 MHz: SW thermal slowdown took the showroom
 *  card to 1,050–1,882 MHz, while a power cap alone held it at 2,212 MHz. */
export const THROTTLE_RATIO = 0.9;

/** NVML clock-event reason bits (nvmlClocksEventReason*), as carried by DCGM
 *  field DCGM_FI_DEV_CLOCKS_EVENT_REASONS when the exporter emits it. */
export const REASON = {
  SW_POWER_CAP: 0x4,
  HW_SLOWDOWN: 0x8,
  SW_THERMAL: 0x20,
  HW_THERMAL: 0x40,
  HW_POWER_BRAKE: 0x80,
} as const;
const HW_MASK = REASON.HW_SLOWDOWN | REASON.HW_THERMAL | REASON.HW_POWER_BRAKE;

export interface GpuHeatInput {
  tempC: number;
  /** SM clock now (MHz); null/undefined when not exported. */
  smClockMHz?: number | null;
  /** The card's reference SM clock (MHz): the highest it ran recently. */
  smClockMaxMHz?: number | null;
  /** Clock-event reason bitmask; null/undefined when not exported. */
  clockEventReasons?: number | null;
}

export interface GpuHeat {
  health: GpuHealth;
  state: GpuHeatState;
  /** Short wording for the state, e.g. "throttled to 1,260 MHz (heat)". Empty
   *  when cool. Never names a workload. */
  detail: string;
}

const known = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0;

const mhz = (v: number) => `${Math.round(v).toLocaleString("en-US")} MHz`;

export function gpuHeat(g: GpuHeatInput): GpuHeat {
  const reasons = Number.isFinite(g.clockEventReasons) ? (g.clockEventReasons as number) : null;

  if (reasons !== null && (reasons & HW_MASK) !== 0) {
    return { health: "fail", state: "hw_slowdown", detail: "hardware slowdown" };
  }
  if (g.tempC >= CRITICAL_C) {
    return { health: "fail", state: "overheating", detail: "overheating" };
  }

  const swThermal = reasons !== null && (reasons & REASON.SW_THERMAL) !== 0;
  if (g.tempC >= HOT_C || swThermal) {
    // With reasons exported they decide; otherwise a clock clearly below the
    // card's maximum while hot is read as the driver's heat slowdown.
    const lowered =
      reasons !== null
        ? swThermal
        : known(g.smClockMHz) &&
          known(g.smClockMaxMHz) &&
          g.smClockMHz < g.smClockMaxMHz * THROTTLE_RATIO;
    if (lowered) {
      return {
        health: "warn",
        state: "throttled",
        detail: known(g.smClockMHz)
          ? `throttled to ${mhz(g.smClockMHz)} (heat)`
          : "throttled (heat)",
      };
    }
    return { health: "warn", state: "hot", detail: "hot" };
  }
  if (g.tempC >= WARM_C) {
    return { health: "ok", state: "warm", detail: "warm" };
  }
  return { health: "ok", state: "cool", detail: "" };
}

const RANK: Record<GpuHealth, number> = { ok: 0, warn: 1, fail: 2 };

/** The hottest card's signal: worst health first, then highest temperature.
 *  Null for no cards. */
export function worstGpuHeat<T extends GpuHeatInput>(
  gpus: T[],
): (GpuHeat & { gpu: T }) | null {
  let best: (GpuHeat & { gpu: T }) | null = null;
  for (const gpu of gpus) {
    const h = gpuHeat(gpu);
    if (
      !best ||
      RANK[h.health] > RANK[best.health] ||
      (RANK[h.health] === RANK[best.health] && gpu.tempC > best.gpu.tempC)
    ) {
      best = { ...h, gpu };
    }
  }
  return best;
}

import "server-only";
import { promQuery, gpuIndexOf, type PromResult } from "@/lib/helpers/prometheus";
import { gpuSeriesQuery } from "@/lib/gpu-busy";

// Inputs of the GPU heat signal (src/lib/gpu-heat.ts) that come from
// Prometheus, per GPU index:
//  - SM clock now: DCGM_FI_DEV_SM_CLOCK, averaged over 1 min so the wording
//    does not flip between samples (the clock moves every scrape while the
//    driver holds a hot card).
//  - Reference maximum: the highest SM clock in the last 24 h. dcgm-exporter
//    does not emit the card's max clock by default, and the highest clock the
//    card actually ran is the figure "throttled" is measured against.
//  - Clock-event reasons: DCGM_FI_DEV_CLOCKS_EVENT_REASONS (named
//    DCGM_FI_DEV_CLOCK_THROTTLE_REASONS before DCGM 3.3). Not in
//    dcgm-exporter's default counters, so absent unless the exporter's counter
//    list adds it; when present it is what tells a hardware slowdown apart.

export interface GpuClockFields {
  smClockMHz: number | null;
  smClockMaxMHz: number | null;
  clockEventReasons: number | null;
}

const REASONS_SERIES =
  '{__name__=~"DCGM_FI_DEV_CLOCKS_EVENT_REASONS|DCGM_FI_DEV_CLOCK_THROTTLE_REASONS"}';

export const GPU_CLOCK_QUERIES = {
  smClock: gpuSeriesQuery("DCGM_FI_DEV_SM_CLOCK", "1m"),
  smClockMax: "max by (gpu, GPU, modelName) (max_over_time(DCGM_FI_DEV_SM_CLOCK[24h]))",
  reasons: gpuSeriesQuery(REASONS_SERIES),
} as const;

function byGpu(results: PromResult[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of results) {
    const v = parseFloat(r.value[1]);
    if (!Number.isFinite(v)) continue;
    const g = gpuIndexOf(r.metric);
    out.set(g, Math.max(out.get(g) ?? -Infinity, v));
  }
  return out;
}

async function safeQuery(q: string): Promise<{ results: PromResult[]; warning?: string }> {
  try {
    return await promQuery(q);
  } catch (err) {
    return { results: [], warning: `Prometheus query failed: ${String(err)}` };
  }
}

/** Always resolves; a missing series reads null for that field. */
export async function collectGpuClocks(): Promise<{
  forGpu: (gpuIdx: string) => GpuClockFields;
  warnings: string[];
}> {
  const [clock, max, reasons] = await Promise.all([
    safeQuery(GPU_CLOCK_QUERIES.smClock),
    safeQuery(GPU_CLOCK_QUERIES.smClockMax),
    safeQuery(GPU_CLOCK_QUERIES.reasons),
  ]);
  const warnings: string[] = [];
  for (const r of [clock, max, reasons]) if (r.warning) warnings.push(r.warning);
  const clockBy = byGpu(clock.results);
  const maxBy = byGpu(max.results);
  const reasonsBy = byGpu(reasons.results);
  return {
    forGpu: (g) => ({
      smClockMHz: clockBy.get(g) ?? null,
      smClockMaxMHz: maxBy.get(g) ?? null,
      clockEventReasons: reasonsBy.get(g) ?? null,
    }),
    warnings,
  };
}

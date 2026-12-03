import "server-only";
import { promQuery, gpuIndexOf, type PromResult } from "@/lib/helpers/prometheus";
import type { GpuBusyFields, GpuBusySource } from "@/lib/gpu-busy-shared";

/**
 * "GPU busy" — the one per-card utilisation figure the console shows.
 *
 * The headline is `DCGM_FI_PROF_GR_ENGINE_ACTIVE` × 100: the fraction of time
 * the graphics/compute engine had work, averaged by DCGM over its sample
 * period. `DCGM_FI_DEV_GPU_UTIL` (what `nvidia-smi` calls utilization.gpu) is
 * a single sampled flag and misreports both ways on the showroom box: measured
 * 2026-12-03 in VSS mode it averaged 1.5 % over 2 min while GR_ENGINE_ACTIVE
 * averaged 0.51 and the RT-VLM ran 6 streams; in LLM mode it read 88–100 %
 * while tensor activity was 8–11 %. It stays as a labelled secondary value,
 * and is the headline only on a box whose exporter emits no PROF fields
 * (`source: "gpu_util"`, which the UI labels).
 *
 * Every query is deduplicated per GPU with `max by (gpu, GPU)`. The
 * dcgm-exporter's pod mapping stamps `exported_pod`/`exported_namespace` with
 * one of the pods sharing a time-sliced card, and the stamped pod alternates
 * between scrapes, so one exporter writes several series per card. Reading
 * the first series per index then sees only the scrapes that pod was stamped
 * on, and averaging the series would weight them by that split; `max by` per
 * evaluation step collapses them to one value per card (and takes the higher
 * of two exporters, never their mean).
 */

export type { GpuBusySource };
/** DCGM `modelName` rides along so a card only these queries reported is
 *  still named. */
export type GpuBusy = GpuBusyFields & { modelName?: string };

/** Subquery resolution for windowed reads: the DCGM ServiceMonitor scrapes
 *  every 15 s. */
const STEP = "15s";

/** PromQL for one DCGM field, one series per GPU. With a window (e.g. "2m"),
 *  the per-step deduped value averaged over it. */
export function gpuSeriesQuery(metric: string, window?: string): string {
  const dedup = `max by (gpu, GPU, modelName) (${metric})`;
  return window ? `avg_over_time((${dedup})[${window}:${STEP}])` : dedup;
}

function byGpu(results: PromResult[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of results) {
    const v = parseFloat(r.value[1]);
    if (!Number.isFinite(v)) continue;
    const g = gpuIndexOf(r.metric);
    // The query already aggregates per GPU; max again so a caller handing in
    // raw series still never averages them.
    out.set(g, Math.max(out.get(g) ?? -Infinity, v));
  }
  return out;
}

const clampPct = (v: number) => Math.min(100, Math.max(0, v));

/** Per GPU index, the busy figure plus its secondaries. Always resolves:
 *  Prometheus failures land in `warnings` and the map is empty. */
export async function collectGpuBusy(
  opts: { window?: string } = {},
): Promise<{ byGpu: Map<string, GpuBusy>; warnings: string[] }> {
  const [gr, tensor, util] = await Promise.all([
    promQuery(gpuSeriesQuery("DCGM_FI_PROF_GR_ENGINE_ACTIVE", opts.window)),
    promQuery(gpuSeriesQuery("DCGM_FI_PROF_PIPE_TENSOR_ACTIVE", opts.window)),
    promQuery(gpuSeriesQuery("DCGM_FI_DEV_GPU_UTIL", opts.window)),
  ]);
  const warnings: string[] = [];
  for (const r of [gr, tensor, util]) if (r.warning) warnings.push(r.warning);

  const grBy = byGpu(gr.results);
  const tensorBy = byGpu(tensor.results);
  const utilBy = byGpu(util.results);
  const nameBy = new Map<string, string>();
  for (const r of [...gr.results, ...util.results]) {
    const g = gpuIndexOf(r.metric);
    if (r.metric["modelName"] && !nameBy.has(g)) nameBy.set(g, r.metric["modelName"]);
  }

  const out = new Map<string, GpuBusy>();
  for (const g of new Set([...grBy.keys(), ...utilBy.keys()])) {
    const grV = grBy.get(g);
    const utilV = utilBy.get(g);
    const tensorV = tensorBy.get(g);
    out.set(g, {
      busyPct: clampPct(grV !== undefined ? grV * 100 : (utilV ?? 0)),
      source: grV !== undefined ? "gr_engine" : "gpu_util",
      tensorPct: tensorV !== undefined ? clampPct(tensorV * 100) : null,
      devUtilPct: utilV !== undefined ? clampPct(utilV) : null,
      ...(nameBy.has(g) ? { modelName: nameBy.get(g) } : {}),
    });
  }
  return { byGpu: out, warnings };
}

/** The GpuState/GpuStateShort fields for one GPU index. A card with no busy
 *  series at all reads 0 on the GPU_UTIL source, never a made-up GR figure. */
export function busyFieldsFor(
  byGpu: Map<string, GpuBusy>,
  gpuIdx: string,
): { utilGpu: number; utilSource: GpuBusySource; tensorPct: number | null; devUtilPct: number | null } {
  const b = byGpu.get(gpuIdx);
  return {
    utilGpu: b?.busyPct ?? 0,
    utilSource: b?.source ?? "gpu_util",
    tensorPct: b?.tensorPct ?? null,
    devUtilPct: b?.devUtilPct ?? null,
  };
}

/** Index-only pseudo-series so `gpuIndices()` counts a card that only the
 *  busy queries reported. */
export function busyIndexSeries(byGpu: Map<string, GpuBusy>): PromResult[] {
  return [...byGpu.entries()].map(([gpu, b]) => ({
    metric: { gpu, ...(b.modelName ? { modelName: b.modelName } : {}) },
    value: [0, "0"] as [number, string],
  }));
}

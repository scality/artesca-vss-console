import type { GpuState } from "@/lib/types";
import { busyLabel, busySecondary } from "@/lib/gpu-busy-shared";

export interface GpuKpiHeadline {
  /** Busiest card's util%, rounded. Null when no GPUs reported. */
  value: number | null;
  /** The busiest card, named by index — e.g. "GPU 0". Null when no GPUs. */
  label: string | null;
  /** Every card's util%, ascending by index — e.g. "GPU 0 · 47% · GPU 1 · 0%". */
  perCard: string;
  /** The tile's name: "GPU busy (2m avg)", or the GPU_UTIL fallback's label
   *  when any card has no PROF fields. */
  tileLabel: string;
  /** The busiest card's secondaries, e.g. "tensor 26% · GPU_UTIL 2%". */
  secondary: string;
}

/** GPU busy KPI headline: the busiest card's 2-min rolling average, named by
 *  index — never an average across cards. Averaging masks a saturated card
 *  behind an idle one by design (a second GPU sitting idle on purpose): the
 *  showroom's VLM card running at 47% and its idle sibling at 0% averaged to
 *  23%, reading as comfortable headroom while the working card was the one
 *  that mattered. Ties break on the lower index so the value is stable. */
export function busiestGpuHeadline(gpus: GpuState[]): GpuKpiHeadline {
  if (gpus.length === 0) {
    return { value: null, label: null, perCard: "", tileLabel: `${busyLabel(undefined)} (2m avg)`, secondary: "" };
  }
  const sorted = [...gpus].sort((a, b) => a.index - b.index);
  const busiest = sorted.reduce((best, g) => (g.utilGpu > best.utilGpu ? g : best), sorted[0]);
  const perCard = sorted.map((g) => `GPU ${g.index} · ${Math.round(g.utilGpu)}%`).join(" · ");
  return {
    value: Math.round(busiest.utilGpu),
    label: `GPU ${busiest.index}`,
    perCard,
    tileLabel: `${busyLabel(sorted.some((g) => g.utilSource === "gpu_util") ? "gpu_util" : "gr_engine")} (2m avg)`,
    secondary: busySecondary(busiest),
  };
}

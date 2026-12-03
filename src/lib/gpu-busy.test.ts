import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/helpers/prometheus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/helpers/prometheus")>()),
  promQuery: vi.fn(),
}));

import { promQuery } from "@/lib/helpers/prometheus";
import { collectGpuBusy, gpuSeriesQuery, busyFieldsFor, busyIndexSeries } from "./gpu-busy";
import { busyLabel, busySecondary } from "./gpu-busy-shared";

const mockPromQuery = vi.mocked(promQuery);
type Res = { results: Array<{ metric: Record<string, string>; value: [number, string] }>; warning?: string };
const empty: Res = { results: [] };
const series = (rows: Array<[Record<string, string>, number]>): Res => ({
  results: rows.map(([metric, v]) => ({ metric, value: [0, String(v)] })),
});

/** Answer by DCGM field name. */
function mockFields(f: { gr?: Res; tensor?: Res; util?: Res }) {
  mockPromQuery.mockImplementation(async (q: string) => {
    if (q.includes("DCGM_FI_PROF_GR_ENGINE_ACTIVE")) return f.gr ?? empty;
    if (q.includes("DCGM_FI_PROF_PIPE_TENSOR_ACTIVE")) return f.tensor ?? empty;
    if (q.includes("DCGM_FI_DEV_GPU_UTIL")) return f.util ?? empty;
    throw new Error(`unexpected query ${q}`);
  });
}

describe("gpuSeriesQuery", () => {
  it("dedupes per GPU with max, never avg or sum across series", () => {
    expect(gpuSeriesQuery("DCGM_FI_PROF_GR_ENGINE_ACTIVE")).toBe(
      "max by (gpu, GPU, modelName) (DCGM_FI_PROF_GR_ENGINE_ACTIVE)",
    );
  });

  it("averages the deduped series over a window with a 15 s subquery step", () => {
    // The raw avg_over_time(M[2m]) averaged each exporter-stamped series on
    // its own, and the console read whichever came first: 1.5 % on
    // 2026-12-03 while the card was busy.
    expect(gpuSeriesQuery("DCGM_FI_DEV_GPU_UTIL", "2m")).toBe(
      "avg_over_time((max by (gpu, GPU, modelName) (DCGM_FI_DEV_GPU_UTIL))[2m:15s])",
    );
  });
});

describe("collectGpuBusy", () => {
  beforeEach(() => {
    mockPromQuery.mockReset();
  });

  it("headlines GR_ENGINE_ACTIVE × 100 and keeps tensor and GPU_UTIL as secondaries", async () => {
    mockFields({
      gr: series([[{ gpu: "0", modelName: "NVIDIA RTX PRO 6000" }, 0.51]]),
      tensor: series([[{ gpu: "0" }, 0.26]]),
      util: series([[{ gpu: "0" }, 1.5]]),
    });
    const { byGpu, warnings } = await collectGpuBusy({ window: "2m" });
    expect(warnings).toEqual([]);
    expect(byGpu.get("0")).toEqual({
      busyPct: 51,
      source: "gr_engine",
      tensorPct: 26,
      devUtilPct: 1.5,
      modelName: "NVIDIA RTX PRO 6000",
    });
    const queries = mockPromQuery.mock.calls.map(([q]) => q);
    expect(queries.every((q) => q.startsWith("avg_over_time((max by (gpu, GPU, modelName) ("))).toBe(true);
  });

  it("takes the higher of two series for one GPU, never their mean", async () => {
    // Two exporters (or one stamping two pods) for GPU 0.
    mockFields({
      gr: series([
        [{ gpu: "0", exported_pod: "vss-vios-streamprocessing-0" }, 0.7],
        [{ gpu: "0", exported_pod: "vllm-lmcache-x" }, 0.1],
      ]),
      util: series([
        [{ gpu: "0", exported_pod: "a" }, 8],
        [{ gpu: "0", exported_pod: "b" }, 2],
      ]),
    });
    const { byGpu } = await collectGpuBusy();
    expect(byGpu.size).toBe(1);
    expect(byGpu.get("0")?.busyPct).toBeCloseTo(70, 6);
    expect(byGpu.get("0")?.devUtilPct).toBe(8);
  });

  it("falls back to GPU_UTIL per GPU when the PROF fields are absent, and says so", async () => {
    mockFields({
      gr: series([[{ gpu: "0" }, 0.4]]),
      util: series([
        [{ gpu: "0" }, 3],
        [{ gpu: "1" }, 55],
      ]),
    });
    const { byGpu } = await collectGpuBusy();
    expect(byGpu.get("0")).toMatchObject({ busyPct: 40, source: "gr_engine" });
    expect(byGpu.get("1")).toEqual({ busyPct: 55, source: "gpu_util", tensorPct: null, devUtilPct: 55 });
  });

  it("degrades to an empty map plus the warnings when Prometheus is unreachable", async () => {
    mockPromQuery.mockResolvedValue({ results: [], warning: "Prometheus unreachable" });
    const { byGpu, warnings } = await collectGpuBusy();
    expect(byGpu.size).toBe(0);
    expect(warnings).toHaveLength(3);
  });

  it("clamps to 0–100", async () => {
    mockFields({ gr: series([[{ gpu: "0" }, 1.02]]), tensor: series([[{ gpu: "0" }, -0.01]]) });
    const { byGpu } = await collectGpuBusy();
    expect(byGpu.get("0")).toMatchObject({ busyPct: 100, tensorPct: 0 });
  });
});

describe("busyFieldsFor / busyIndexSeries", () => {
  it("maps a GPU to the GpuState fields, and a missing one to 0 on the GPU_UTIL source", () => {
    const byGpu = new Map([
      ["0", { busyPct: 51, source: "gr_engine" as const, tensorPct: 26, devUtilPct: 1.5, modelName: "X" }],
    ]);
    expect(busyFieldsFor(byGpu, "0")).toEqual({ utilGpu: 51, utilSource: "gr_engine", tensorPct: 26, devUtilPct: 1.5 });
    expect(busyFieldsFor(byGpu, "1")).toEqual({ utilGpu: 0, utilSource: "gpu_util", tensorPct: null, devUtilPct: null });
    expect(busyIndexSeries(byGpu)).toEqual([{ metric: { gpu: "0", modelName: "X" }, value: [0, "0"] }]);
  });
});

describe("busyLabel / busySecondary", () => {
  it("labels the fallback and never repeats GPU_UTIL when it is the headline", () => {
    expect(busyLabel("gr_engine")).toBe("GPU busy");
    expect(busyLabel("gpu_util")).toBe("GPU util (GPU_UTIL, no PROF fields)");
    expect(busySecondary({ utilSource: "gr_engine", tensorPct: 26.4, devUtilPct: 1.5 })).toBe("tensor 26% · GPU_UTIL 2%");
    expect(busySecondary({ utilSource: "gpu_util", tensorPct: null, devUtilPct: 40 })).toBe("");
  });
});

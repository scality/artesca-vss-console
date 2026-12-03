import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/helpers/prometheus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/helpers/prometheus")>()),
  promQuery: vi.fn(),
}));

import { promQuery } from "@/lib/helpers/prometheus";
import { collectStreamDensity } from "./stream-density";

const mockPromQuery = vi.mocked(promQuery);
type Sample = { metric: Record<string, string>; value: [number, string] };
const vec = (v: number) => ({ results: [{ metric: {}, value: [0, String(v)] as [number, string] }] });
const empty = { results: [] as Sample[] };

/** DCGM-shaped result set: one sample per GPU index. */
const perGpu = (byIndex: Record<string, number>, modelName?: string) => ({
  results: Object.entries(byIndex).map(([gpu, v]) => ({
    metric: { gpu, ...(modelName ? { modelName } : {}) },
    value: [0, String(v)] as [number, string],
  })),
});

/** Answers each query by what it asks for, in the order the positional lists
 *  below give them: reqRate, over1s, p95, tokens, streams, GPU_UTIL, FB_USED,
 *  FB_TOTAL, FB_FREE. The PROF fields answer `extra` (empty by default, so the
 *  busy figure falls back to GPU_UTIL). */
function mockSeries(
  values: Array<{ results: Sample[]; warning?: string }>,
  extra: { gr?: { results: Sample[] }; tensor?: { results: Sample[] } } = {},
) {
  const keys = [
    "vlm_latency_seconds_count[5m]))",
    "1 - (",
    "histogram_quantile",
    "vlm_output_tokens",
    "active_live_streams",
    "DCGM_FI_DEV_GPU_UTIL",
    "DCGM_FI_DEV_FB_USED",
    "DCGM_FI_DEV_FB_TOTAL",
    "DCGM_FI_DEV_FB_FREE",
  ];
  mockPromQuery.mockImplementation(async (q: string) => {
    if (q.includes("DCGM_FI_PROF_GR_ENGINE_ACTIVE")) return extra.gr ?? empty;
    if (q.includes("DCGM_FI_PROF_PIPE_TENSOR_ACTIVE")) return extra.tensor ?? empty;
    // The over-1s query also contains the count series; test it first.
    const i = q.startsWith("1 - (") ? 1 : keys.findIndex((k) => q.includes(k));
    if (i < 0) throw new Error(`unexpected query ${q}`);
    return values[i];
  });
}

describe("collectStreamDensity", () => {
  beforeEach(() => {
    mockPromQuery.mockReset();
  });

  it("headlines GR_ENGINE_ACTIVE × 100, with tensor and GPU_UTIL as secondaries", async () => {
    // The 2026-12-03 showroom shape: GPU_UTIL 1.5 % while the engine was
    // active half the time.
    mockSeries(
      [vec(0.5), vec(0.1), vec(0.8), vec(420), vec(6), perGpu({ "0": 1.5 }), perGpu({ "0": 80000 }), perGpu({ "0": 98304 }), empty],
      { gr: perGpu({ "0": 0.51 }), tensor: perGpu({ "0": 0.26 }) },
    );
    const snap = await collectStreamDensity(10);
    expect(snap.gpu).toMatchObject({ utilPct: 51, utilSource: "gr_engine", tensorPct: 26, devUtilPct: 1.5 });
  });

  it("computes implied streams from reqPerSec × chunk duration", async () => {
    mockSeries([
      vec(0.5), // reqPerSec
      vec(0.1), // pctOver1s
      vec(0.8), // p95 secs
      vec(420), // tokens/sec
      vec(5), // active_live_streams
      perGpu({ "0": 88 }), // gpu util
      perGpu({ "0": 80000 }), // mem used MiB
      perGpu({ "0": 98304 }), // mem total MiB
      empty, // mem free MiB
    ]);
    const snap = await collectStreamDensity(30);
    expect(snap.estimatedActiveStreams).toBe(15);
    expect(snap.activeStreams).toBe(5);
    expect(snap.latencyP95Ms).toBe(800);
    expect(snap.verdict).toBe("ok");
    expect(snap.gpu).toEqual({
      index: 0,
      name: "GPU 0",
      utilPct: 88,
      utilSource: "gpu_util",
      tensorPct: null,
      devUtilPct: 88,
      memUsedMiB: 80000,
      memTotalMiB: 98304,
    });
  });

  it("headlines the busiest card, not the first DCGM listed", async () => {
    // The showroom shape: GPU 0 idle with an unrelated tenant, the VLM pinning
    // GPU 1. Reading results[0] reported 0% while the working card sat at 92%.
    mockSeries([
      vec(0.04),
      vec(0.1),
      vec(9.25),
      vec(13.6),
      vec(5),
      perGpu({ "0": 0, "1": 92 }, "NVIDIA RTX PRO 6000 Blackwell Server Edition"),
      perGpu({ "0": 7044, "1": 71568 }),
      perGpu({ "0": 97887, "1": 97887 }),
      empty,
    ]);
    const snap = await collectStreamDensity(30);
    expect(snap.gpus.map((g) => g.index)).toEqual([0, 1]);
    expect(snap.gpu?.index).toBe(1);
    expect(snap.gpu?.utilPct).toBe(92);
    expect(snap.gpu?.name).toBe("NVIDIA RTX PRO 6000 Blackwell Server Edition");
    expect(snap.gpus[0]).toMatchObject({ index: 0, utilPct: 0, memUsedMiB: 7044 });
  });

  it("derives VRAM total from used + free when DCGM omits FB_TOTAL", async () => {
    mockSeries([
      vec(0.5),
      vec(0.1),
      vec(0.8),
      vec(420),
      vec(2),
      perGpu({ "1": 92 }),
      perGpu({ "1": 71568 }),
      empty, // no FB_TOTAL
      perGpu({ "1": 25681 }), // FB_FREE
    ]);
    const snap = await collectStreamDensity(30);
    expect(snap.gpu?.memTotalMiB).toBe(71568 + 25681);
  });

  it("reports memTotalMiB 0 rather than a bogus total when DCGM has neither", async () => {
    mockSeries([
      vec(0.5),
      vec(0.1),
      vec(0.8),
      vec(420),
      vec(2),
      perGpu({ "0": 12 }),
      empty,
      empty,
      empty,
    ]);
    const snap = await collectStreamDensity(30);
    expect(snap.gpu?.memTotalMiB).toBe(0);
  });

  it("is ok at a 30 s chunk when every request is over 1 s but P95 uses 29 % of the chunk", async () => {
    mockSeries([
      vec(0.167), // reqPerSec: 5 streams / 30 s
      vec(1), // 100 % over 1 s
      vec(8.75), // p95 secs
      vec(48),
      vec(5), // active_live_streams
      perGpu({ "0": 92 }),
      perGpu({ "0": 71568 }),
      perGpu({ "0": 97249 }),
      empty,
    ]);
    const snap = await collectStreamDensity(30);
    expect(snap.pctOver1s).toBe(1);
    expect(snap.chunkBudgetUsed).toBeCloseTo(0.2917, 3);
    expect(snap.verdict).toBe("ok");
  });

  it("flags saturated when P95 reaches 80 % of the chunk", async () => {
    mockSeries([
      vec(0.5),
      vec(1),
      vec(25), // 25 s of a 30 s chunk
      vec(150),
      vec(15),
      perGpu({ "0": 99 }),
      perGpu({ "0": 95000 }),
      perGpu({ "0": 98304 }),
      empty,
    ]);
    const snap = await collectStreamDensity(30);
    expect(snap.verdict).toBe("saturated");
  });

  it("warns between 50 % and 80 % of the chunk", async () => {
    mockSeries([
      vec(0.5),
      vec(1),
      vec(18), // 60 %
      vec(150),
      vec(15),
      perGpu({ "0": 99 }),
      perGpu({ "0": 95000 }),
      perGpu({ "0": 98304 }),
      empty,
    ]);
    const snap = await collectStreamDensity(30);
    expect(snap.verdict).toBe("warn");
  });

  it("flags saturated when the VLM holds two more streams than it serves requests for", async () => {
    mockSeries([
      vec(0.1), // 3 implied streams
      vec(1),
      vec(5), // 17 % of the chunk — latency alone looks fine
      vec(150),
      vec(5), // but 5 streams are attached
      perGpu({ "0": 99 }),
      perGpu({ "0": 95000 }),
      perGpu({ "0": 98304 }),
      empty,
    ]);
    const snap = await collectStreamDensity(30);
    expect(snap.estimatedActiveStreams).toBe(3);
    expect(snap.verdict).toBe("saturated");
  });

  it("degrades to nulls + unknown verdict when Prometheus is unreachable", async () => {
    mockPromQuery.mockResolvedValue({ ...empty, warning: "Prometheus unreachable" });
    const snap = await collectStreamDensity(30);
    expect(snap.reqPerSec).toBeNull();
    expect(snap.activeStreams).toBeNull();
    expect(snap.estimatedActiveStreams).toBeNull();
    expect(snap.gpus).toEqual([]);
    expect(snap.gpu).toBeNull();
    expect(snap.verdict).toBe("unknown");
    expect(snap.warnings.length).toBeGreaterThan(0);
  });

  it("reads the VLM series, not nim_*", async () => {
    mockPromQuery.mockResolvedValue(empty);
    await collectStreamDensity(30);
    const queries = mockPromQuery.mock.calls.map(([q]) => q);
    expect(queries.some((q) => q.includes("nim_"))).toBe(false);
    expect(queries).toContain("sum(rate(vlm_latency_seconds_count[5m]))");
    expect(queries).toContain("sum(active_live_streams)");
    expect(queries.some((q) => q.includes('vlm_latency_seconds_bucket{le="1.0"}'))).toBe(true);
  });
});

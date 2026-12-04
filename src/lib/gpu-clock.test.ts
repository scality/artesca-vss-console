import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/helpers/prometheus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/helpers/prometheus")>()),
  promQuery: vi.fn(),
}));

import { promQuery } from "@/lib/helpers/prometheus";
import { collectGpuClocks, GPU_CLOCK_QUERIES } from "./gpu-clock";

const mockPromQuery = vi.mocked(promQuery);
const series = (rows: Array<[Record<string, string>, number]>) => ({
  results: rows.map(([metric, v]) => ({ metric, value: [0, String(v)] as [number, string] })),
});

// Braces: a function returned from beforeEach is run as its teardown.
beforeEach(() => {
  mockPromQuery.mockReset();
});

describe("GPU_CLOCK_QUERIES", () => {
  it("dedupes every read per GPU with max before any window", () => {
    expect(GPU_CLOCK_QUERIES.smClock).toBe(
      "avg_over_time((max by (gpu, GPU, modelName) (DCGM_FI_DEV_SM_CLOCK))[1m:15s])",
    );
    expect(GPU_CLOCK_QUERIES.smClockMax).toMatch(/^max by \(gpu, GPU, modelName\) \(max_over_time\(DCGM_FI_DEV_SM_CLOCK\[24h\]\)\)$/);
    expect(GPU_CLOCK_QUERIES.reasons).toContain("DCGM_FI_DEV_CLOCKS_EVENT_REASONS");
    expect(GPU_CLOCK_QUERIES.reasons).toContain("DCGM_FI_DEV_CLOCK_THROTTLE_REASONS");
  });
});

describe("collectGpuClocks", () => {
  it("keys each field by GPU index and reads null for a series the exporter lacks", async () => {
    mockPromQuery.mockImplementation(async (q: string) => {
      if (q === GPU_CLOCK_QUERIES.smClock) return series([[{ gpu: "0" }, 1260.4], [{ gpu: "1" }, 2400]]);
      if (q === GPU_CLOCK_QUERIES.smClockMax) return series([[{ gpu: "0" }, 2422], [{ gpu: "0" }, 2100]]);
      if (q === GPU_CLOCK_QUERIES.reasons) return { results: [] };
      throw new Error(`unexpected query ${q}`);
    });
    const { forGpu, warnings } = await collectGpuClocks();
    expect(warnings).toEqual([]);
    expect(forGpu("0")).toEqual({ smClockMHz: 1260.4, smClockMaxMHz: 2422, clockEventReasons: null });
    expect(forGpu("1")).toEqual({ smClockMHz: 2400, smClockMaxMHz: null, clockEventReasons: null });
    expect(forGpu("7")).toEqual({ smClockMHz: null, smClockMaxMHz: null, clockEventReasons: null });
  });

  it("never throws: a failing Prometheus is a warning and null fields", async () => {
    mockPromQuery.mockRejectedValue(new Error("down"));
    const { forGpu, warnings } = await collectGpuClocks();
    expect(warnings).toHaveLength(3);
    expect(forGpu("0").smClockMHz).toBeNull();
  });
});

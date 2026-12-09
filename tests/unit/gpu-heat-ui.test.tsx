// The GPU heat signal as the three overview surfaces render it: the operator
// health banner, the kiosk hero verdict and the GPU card. A card the driver is
// slowing down for heat is orange; red only for overheating or a hardware
// slowdown (src/lib/gpu-heat.ts).
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HealthBanner } from "@/components/overview/HealthBanner";
import { KioskHero } from "@/components/overview/KioskHero";
import { GpuCard } from "@/components/overview/GpuCard";
import type { GpuState, OverviewSnapshot } from "@/lib/types";
import fixture from "../fixtures/overview.json";

const MAX = 2422;

function gpu(over: Partial<GpuState>): GpuState {
  return {
    index: 0,
    name: "NVIDIA RTX PRO 6000 Blackwell Server Edition",
    memoryUsedMiB: 60_000,
    memoryTotalMiB: 97_887,
    utilGpu: 50,
    utilSource: "gr_engine",
    utilMem: 61,
    tempC: 54,
    powerW: 120,
    smClockMHz: MAX,
    smClockMaxMHz: MAX,
    clockEventReasons: null,
    processes: [],
    ...over,
  };
}

// Everything but the GPU healthy, so the GPU decides the verdict.
function snapshot(g: GpuState): OverviewSnapshot {
  const base = fixture as unknown as OverviewSnapshot;
  return {
    ...base,
    namespaces: { vss: { total: 3, ready: 3, failed: 0 } },
    nim: { ready: true, warmupPct: 100, queueDepth: 0 },
    kafka: {},
    cameraSim: { ...base.cameraSim, instanceState: "running", pathsReady: 5, pathsTotal: 5 },
    gpus: [g],
  };
}

const banner = (g: GpuState) =>
  renderToStaticMarkup(<HealthBanner overview={snapshot(g)} warningCount={0} />);
const hero = (g: GpuState) =>
  renderToStaticMarkup(
    <KioskHero overview={snapshot(g)} extras={{ archiveTotal: 0, last24h: 0, recent: [], warnings: [] }} />,
  );
const card = (g: GpuState) => renderToStaticMarkup(<GpuCard gpu={g} />);

describe("GPU heat on the overview", () => {
  it("85 °C at 1,260 MHz: Degraded, not Critical; card says throttled to 1,260 MHz (heat)", () => {
    const g = gpu({ tempC: 85, smClockMHz: 1260, powerW: 300 });
    const b = banner(g);
    expect(b).toContain("Degraded");
    expect(b).not.toContain("Critical");
    expect(b).toContain("max 85°C · throttled to 1,260 MHz (heat)");
    const h = hero(g);
    expect(h).toContain("Running — some signals degraded");
    expect(h).toContain("85°C · throttled (heat)");
    const c = card(g);
    expect(c).toContain('data-health="warn"');
    expect(c).toContain("throttled to 1,260 MHz (heat)");
  });

  it("74 °C at full clock: warm, still healthy, no extra wording on the card", () => {
    const g = gpu({ tempC: 74 });
    expect(banner(g)).toContain("All systems operational");
    expect(banner(g)).toContain("· warm");
    expect(hero(g)).toContain("All systems operational");
    const c = card(g);
    expect(c).toContain('data-health="ok"');
    expect(c).not.toContain("throttled");
  });

  it("54 °C at 2,422 MHz: all green", () => {
    const g = gpu({ tempC: 54 });
    expect(banner(g)).toContain("All systems operational");
    expect(hero(g)).toContain("All systems operational");
    expect(card(g)).toContain('data-health="ok"');
  });

  it("95 °C stays Critical and red", () => {
    const g = gpu({ tempC: 95, smClockMHz: 1100 });
    expect(banner(g)).toContain("Critical");
    expect(hero(g)).toContain("Attention needed");
    expect(card(g)).toContain('data-health="fail"');
  });

  it("a hardware thermal slowdown is Critical at any temperature", () => {
    const g = gpu({ tempC: 80, clockEventReasons: 0x40 });
    expect(banner(g)).toContain("Critical");
    expect(banner(g)).toContain("hardware slowdown");
    expect(hero(g)).toContain("Attention needed");
  });
});

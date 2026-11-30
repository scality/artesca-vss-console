// @vitest-environment jsdom
//
// The other pages that show live VSS state follow the same gate as /cameras:
// /topology shows the VSS state instead of the live pipeline (and does not open
// its SSE stream), /incidents keeps its history and replaces the live-feed
// indicators with the VSS state.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { VssStatus } from "@/lib/vss-status-shared";

vi.mock("@/components/KioskProvider", () => ({ useKiosk: () => ({ kiosk: false }) }));
vi.mock("@/components/Shell", () => ({ Shell: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/app/incidents/use-incident-stream", () => ({
  useIncidentStream: () => ({ streamStatus: "connected", sseFailed: false, lastEventAt: null }),
}));

import TopologyPage from "@/app/topology/page";
import IncidentsPage from "@/app/incidents/page";

const RUNNING: VssStatus = { state: "running", mode: "vss", message: "VSS is running", workloads: [] };
const LLM: VssStatus = { state: "llm", mode: "llm", message: "VSS paused — the box is running the LLM (AI Factory)", workloads: [] };
const STARTING: VssStatus = { state: "starting", mode: "vss", message: "VSS is starting: vss-vios-streamprocessing 0/1", workloads: [] };

let vss: VssStatus;

describe("live pages gated on VSS running", () => {
  let container: HTMLDivElement;
  let root: Root;
  const eventSource = vi.fn();

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    eventSource.mockReset();
    vi.stubGlobal("EventSource", eventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.startsWith("/api/vss-status")) return Response.json(vss);
        if (u.startsWith("/api/scenarios")) return Response.json({ scenarios: [], warnings: [] });
        return Response.json({ incidents: [] });
      }),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render(page: React.ReactElement) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  }

  const notice = () => container.querySelector('[data-testid="vss-gate-notice"]');

  it.each([
    ["llm", LLM],
    ["starting", STARTING],
  ])("/topology in %s: the VSS state, and no live pipeline stream", async (state, status) => {
    vss = status;
    await render(<TopologyPage />);
    expect(notice()?.getAttribute("data-state")).toBe(state);
    expect(notice()?.textContent).toContain(status.message);
    expect(eventSource).not.toHaveBeenCalled();
  });

  it("/incidents in llm: the history stays, the live indicators give way to the VSS state", async () => {
    vss = LLM;
    await render(<IncidentsPage />);
    expect(container.textContent).toContain("Incidents");
    expect(notice()?.getAttribute("data-state")).toBe("llm");
    expect(notice()?.textContent).toContain("The live incident feed resumes when VSS runs");
    expect(container.textContent).not.toContain("Live");
    expect(container.textContent).not.toContain("Reconnecting");
  });

  it("/incidents while running: the live indicator, no notice", async () => {
    vss = RUNNING;
    await render(<IncidentsPage />);
    expect(notice()).toBeNull();
    expect(container.textContent).toContain("Live");
  });
});

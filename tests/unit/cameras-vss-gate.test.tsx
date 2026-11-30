// @vitest-environment jsdom
//
// /cameras renders per-camera live status only while VSS runs. In every other
// state it shows the VSS state, what to do, and the stored camera
// configuration read-only — no REC / VLM / PERSISTED badge, no action — and it
// switches to the live table on its own once GET /api/vss-status says running.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { VssStatus } from "@/lib/vss-status-shared";

vi.mock("@/components/KioskProvider", () => ({ useKiosk: () => ({ kiosk: false }) }));
vi.mock("@/components/Shell", () => ({ Shell: ({ children }: { children: React.ReactNode }) => children }));
// The live table is the existing component; here it only has to be told apart.
vi.mock("@/components/cameras/CameraTable", () => ({
  CameraTable: () => <div data-testid="live-camera-table">LIVE TABLE</div>,
}));

import CamerasPage from "@/app/cameras/page";

const RUNNING: VssStatus = { state: "running", mode: "vss", message: "VSS is running", workloads: [] };
const LLM: VssStatus = { state: "llm", mode: "llm", message: "VSS paused — the box is running the LLM (AI Factory)", workloads: [] };
const STARTING: VssStatus = { state: "starting", mode: "vss", message: "VSS is starting: vss-rtvi-vlm 0/1", workloads: [] };
const UNKNOWN: VssStatus = {
  state: "unknown",
  mode: "vss",
  message: "VSS state unknown: statefulset vss-alerts/vss-vios-streamprocessing: forbidden: the console's ServiceAccount cannot get statefulset vss-alerts/vss-vios-streamprocessing",
  workloads: [],
};

/** What /api/cameras answers while VSS is down: the stored config, with the
 *  observed fields every camera then reads as a fault. */
const CAMERAS = {
  cameras: [
    {
      id: "cam-checkout-1",
      role: "checkout",
      description: "Till 1",
      promptId: "theft",
      feeds: [{ id: "f", sensorId: "s", source: "rtsp", rtspUrl: "rtsp://x", vstRegistered: true, replayReady: true, vstRecording: false, vstIngesting: false }],
    },
  ],
  eip: "",
  gcs: { available: true, totalCameras: 1 },
  warnings: [],
};

let vssAnswer: { status: number; body: unknown };

describe("/cameras gated on VSS running", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.startsWith("/api/vss-status")) return Response.json(vssAnswer.body, { status: vssAnswer.status });
        if (u.startsWith("/api/cameras")) return Response.json(CAMERAS);
        if (u.startsWith("/api/prompt")) return Response.json({ sets: [{ id: "theft", name: "Shelf theft", text: "…" }] });
        return Response.json({});
      }),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render() {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <CamerasPage />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
  }

  const notice = () => container.querySelector('[data-testid="vss-gate-notice"]');
  const liveTable = () => container.querySelector('[data-testid="live-camera-table"]');

  function expectNoLiveStatus() {
    expect(liveTable()).toBeNull();
    const text = container.textContent ?? "";
    for (const s of ["NOT RECORDING", "NOT INGESTED", "PERSISTED", "REC", "VLM ?", "probe window", "Add Camera", "Save all to GCS"]) {
      expect(text, s).not.toContain(s);
    }
    expect(container.querySelectorAll("button, select")).toHaveLength(0);
  }

  function expectConfig() {
    const list = container.querySelector('[data-testid="camera-config-list"]');
    expect(list, "read-only camera configuration").not.toBeNull();
    expect(list!.textContent).toContain("cam-checkout-1");
    expect(list!.textContent).toContain("Till 1");
    expect(list!.textContent).toContain("Shelf theft");
  }

  it("running: the live table, no notice", async () => {
    vssAnswer = { status: 200, body: RUNNING };
    await render();
    expect(liveTable()).not.toBeNull();
    expect(notice()).toBeNull();
  });

  it("llm: the pause, the way back, and the configuration read-only", async () => {
    vssAnswer = { status: 200, body: LLM };
    await render();
    expect(notice()?.getAttribute("data-state")).toBe("llm");
    expect(notice()?.textContent).toContain("VSS paused — the box is running the LLM (AI Factory)");
    expect(notice()?.textContent).toContain("Switch the box back to VSS in the AI Factory");
    expectNoLiveStatus();
    expectConfig();
  });

  it("starting: names what is not ready and says to wait", async () => {
    vssAnswer = { status: 200, body: STARTING };
    await render();
    expect(notice()?.getAttribute("data-state")).toBe("starting");
    expect(notice()?.textContent).toContain("VSS is starting: vss-rtvi-vlm 0/1");
    expect(notice()?.textContent).toContain("Wait");
    expectNoLiveStatus();
    expectConfig();
  });

  it("unknown: says why, and offers the live view on request only", async () => {
    vssAnswer = { status: 200, body: UNKNOWN };
    await render();
    expect(notice()?.getAttribute("data-state")).toBe("unknown");
    expect(notice()?.textContent).toContain("forbidden: the console's ServiceAccount cannot get statefulset");
    expect(liveTable()).toBeNull();
    const anyway = [...container.querySelectorAll("button")].find((b) => b.textContent === "Show the live view anyway");
    expect(anyway).toBeTruthy();
    await act(async () => {
      anyway!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(liveTable()).not.toBeNull();
  });

  it("a failed status request is unknown, never running", async () => {
    vssAnswer = { status: 500, body: { error: "boom" } };
    await render();
    expect(notice()?.getAttribute("data-state")).toBe("unknown");
    expect(notice()?.textContent).toContain("HTTP 500");
    expect(liveTable()).toBeNull();
  });

  it("switches to the live table by itself once VSS runs", async () => {
    vssAnswer = { status: 200, body: STARTING };
    await render();
    expect(liveTable()).toBeNull();
    vssAnswer = { status: 200, body: RUNNING };
    await act(async () => {
      await client.refetchQueries({ queryKey: ["vss-status"] });
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(notice()).toBeNull();
    expect(liveTable()).not.toBeNull();
  });
});

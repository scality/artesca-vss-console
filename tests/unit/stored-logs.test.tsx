// @vitest-environment jsdom
//
// The "Stored logs" tab of /logs: what it says when Loki is absent, down or
// empty (three different things), and the one exception to the pause screen —
// while the box is paused the stored logs stay readable and every other tab
// stays paused.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { LogStoreSummary } from "@/lib/log-store-shared";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let search = "";
vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
  usePathname: () => "/logs",
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("@/components/VisitBeacon", () => ({ tabId: () => "0123456789abcdef" }));
vi.mock("@/components/logs/PodPicker", () => ({ PodPicker: () => <div data-testid="live-tail" /> }));

import { redirect } from "next/navigation";
import { KioskProvider } from "@/components/KioskProvider";
import LogsPage from "@/app/logs/page";
import { openingRange } from "@/components/logs/StoredLogs";

const SUMMARY: LogStoreSummary = {
  state: "ok",
  problem: null,
  bucket: "nvidia-vss-logs",
  endpoint: "http://s3.example:80",
  retention: "2w",
  components: [{ namespace: "vss-alerts", component: "vss-agent", linesLastHour: 0, lastLineAt: new Date(Date.now() - 2 * 3600_000).toISOString() }],
  warning: null,
};

let container: HTMLDivElement;
let root: Root;
let mode: string;
let summary: LogStoreSummary;
let linesAnswer: () => Response;
let asked: string[];

beforeEach(() => {
  search = "tab=stored";
  mode = "vss";
  summary = SUMMARY;
  linesAnswer = () =>
    Response.json({ lines: [{ ts: "2026-12-01T09:00:00.000Z", pod: "vss-agent-0", container: "c", line: "hello" }], truncated: false });
  asked = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => {}; // jsdom has none
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    asked.push(url);
    if (url.startsWith("/api/box-mode")) return Response.json({ mode, updatedAt: null, source: "configmap", reason: null });
    if (url.startsWith("/api/logs/store/lines")) return linesAnswer();
    if (url.startsWith("/api/logs/store")) return Response.json(summary);
    return Response.json({ pending: null, last: null });
  }));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}><LogsPage /></QueryClientProvider>);
  });
  await settle();
}
const get = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function pickAgent() {
  const row = [...container.querySelectorAll("button")].find((b) => b.textContent === "vss-agent")!;
  await act(async () => row.click());
  await settle();
}

describe("Stored logs tab", () => {
  it("says where the logs are kept, lists a stopped component, and shows its lines", async () => {
    await render();
    expect(container.textContent).toContain("nvidia-vss-logs");
    expect(container.textContent).toContain("2w");
    await pickAgent();
    expect(asked.at(-1)).toBe("/api/logs/store/lines?namespace=vss-alerts&component=vss-agent&since=24h&limit=500");
    expect(get("stored-lines")!.textContent).toContain("vss-agent-0  hello");
  });

  it("opens a component on a range that holds its last line", () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    expect(openingRange("2026-12-10T11:59:00Z", now)).toBe("24h");
    expect(openingRange("2026-12-08T12:00:00Z", now)).toBe("7d");
    expect(openingRange(null, now)).toBe("7d");
  });

  it.each([
    ["not-configured", "LOKI_URL is not set on this console", "not configured"],
    ["unreachable", "Loki does not answer at http://loki.example:3100 (connection refused)", "cannot be read"],
    ["error", "Loki returned HTTP 500", "cannot be read"],
  ] as const)("%s: the reason, never an empty list", async (state, problem, title) => {
    summary = { ...SUMMARY, state, problem, components: [] };
    await render();
    expect(get("stored-logs-problem")!.textContent).toContain(problem);
    expect(get("stored-logs-problem")!.textContent).toContain(title);
    expect(get("stored-logs-empty")).toBeNull();
    expect(container.querySelector("table")).toBeNull();
  });

  it("an empty Loki is said as such, with no problem", async () => {
    summary = { ...SUMMARY, components: [] };
    await render();
    expect(get("stored-logs-empty")!.textContent).toContain("no line of the last 7 days");
    expect(get("stored-logs-problem")).toBeNull();
  });

  it("no line in the range is said; a failed read shows the reason and no list", async () => {
    linesAnswer = () => Response.json({ lines: [], truncated: false });
    await render();
    await pickAgent();
    expect(get("stored-lines")!.textContent).toContain("No stored line in the last 24h");
    linesAnswer = () => Response.json({ error: "Loki did not answer: connection refused" }, { status: 502 });
    const reload = [...container.querySelectorAll("button")].find((b) => b.textContent === "Reload")!;
    await act(async () => reload.click());
    await settle();
    expect(get("stored-logs-problem")!.textContent).toContain("connection refused");
    expect(get("stored-lines")).toBeNull();
    expect(container.textContent).not.toContain("No stored line");
  });
});

describe("in kiosk mode", () => {
  const refusedWith = (body: BodyInit | null) => () => new Response(body, { status: 403 });

  it("the tab redirects to the overview and asks for no log", async () => {
    // As Next does: redirect() throws, so nothing after it renders.
    vi.mocked(redirect).mockImplementation(() => { throw new Error("NEXT_REDIRECT"); });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        act(async () => {
          root.render(
            <QueryClientProvider client={new QueryClient()}>
              <KioskProvider initialKiosk><LogsPage /></KioskProvider>
            </QueryClientProvider>,
          );
        }),
      ).rejects.toThrow("NEXT_REDIRECT");
      expect(redirect).toHaveBeenCalledWith("/");
      expect(asked.filter((u) => u.startsWith("/api/logs"))).toEqual([]);
    } finally {
      vi.mocked(redirect).mockReset();
      quiet.mockRestore();
    }
  });

  it.each([
    ["the server's reason", JSON.stringify({ error: "the reason the server gave" }), "the reason the server gave."],
    ["the status when the refusal has no reason", JSON.stringify({}), "the console answered HTTP 403."],
    ["the status when the refusal is not JSON", "<html>", "the console answered HTTP 403."],
  ])("a tab opened before kiosk mode shows %s, and no line", async (_what, body, shown) => {
    await render();
    await pickAgent();
    expect(get("stored-lines")!.textContent).toContain("hello");
    linesAnswer = refusedWith(body);
    const reload = [...container.querySelectorAll("button")].find((b) => b.textContent === "Reload")!;
    await act(async () => reload.click());
    await settle();
    expect(get("stored-logs-problem")!.textContent).toContain(shown);
    expect(get("stored-logs-problem")!.textContent).not.toContain("kiosk");
    expect(get("stored-lines")).toBeNull();
    expect(container.textContent).not.toContain("hello");
  });
});

describe("while the box is paused", () => {
  beforeEach(() => { mode = "llm"; });

  it("the stored logs stay readable, under a notice and without the sidebar", async () => {
    await render();
    expect(get("box-mode-pause")).toBeNull();
    expect(get("paused-readable-notice")!.textContent).toContain("VSS is not running.");
    expect(container.querySelector("aside")).toBeNull();
    await pickAgent();
    expect(get("stored-lines")!.textContent).toContain("hello");
    expect(container.textContent).not.toMatch(/llm/i);
  });

  it.each(["", "tab=pods", "tab=camera-sim", "tab=bogus"])("?%s is the pause screen, with the way to the stored logs", async (q) => {
    search = q;
    await render();
    expect(get("box-mode-pause")).not.toBeNull();
    expect(get("live-tail")).toBeNull();
    const links = [...get("box-mode-pause")!.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links).toEqual(["/logs?tab=stored"]);
  });

  it("in vss mode the live tail is the default tab, with no notice", async () => {
    mode = "vss";
    search = "";
    await render();
    expect(get("live-tail")).not.toBeNull();
    expect(get("paused-readable-notice")).toBeNull();
    expect(container.querySelector("aside")).not.toBeNull();
  });
});

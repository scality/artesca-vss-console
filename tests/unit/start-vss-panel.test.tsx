// @vitest-environment jsdom
//
// The pause screen: the whole console while the box is in any mode but vss
// (operator view — Shell swaps the page for PausedScreen). It names the pause,
// gives the way back (Start VSS) and the time of the switch; the panel asks for
// confirmation, then records the request, and the screen follows the request's
// state from GET /api/vss-request. The owner's wording is pinned here, and none
// of it mentions the LLM or links to the AI Factory.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BoxMode } from "@/lib/box-mode-shared";
import type { VssRequestStatus } from "@/lib/vss-request-shared";

vi.mock("@/components/VisitBeacon", () => ({ tabId: () => "0123456789abcdef" }));

import { PausedScreen } from "@/components/PausedScreen";
import { BoxModeBanner } from "@/components/BoxModeBanner";
import { requestLine } from "@/components/StartVssPanel";

const LLM: BoxMode = { mode: "llm", updatedAt: "2026-12-01T09:00:00.000Z", source: "configmap", reason: null };
const AT = "2026-12-01T10:00:00.000Z";
const last = (state: NonNullable<VssRequestStatus["last"]>["state"], extra: Record<string, string> = {}): VssRequestStatus => ({
  pending: state === "pending" ? { id: "a1", requestedAt: AT } : null,
  last: { id: "a1", requestedAt: AT, state, updatedAt: AT, ...extra },
});

let answer: VssRequestStatus;
let posts: { body: unknown; type: string | null }[];

describe("PausedScreen", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    answer = { pending: null, last: null };
    posts = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).startsWith("/api/vss-request") && init?.method === "POST") {
          posts.push({ body: JSON.parse(String(init.body)), type: new Headers(init.headers).get("content-type") });
          answer = last("pending");
          return Response.json({ request: { id: "a1", requestedAt: AT, state: "pending", updatedAt: AT } }, { status: 202 });
        }
        if (String(url).startsWith("/api/vss-request")) return Response.json(answer);
        return Response.json({});
      }),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  async function render(boxMode: BoxMode = LLM) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <PausedScreen boxMode={boxMode} />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  const screen = () => container.querySelector<HTMLElement>('[data-testid="box-mode-pause"]');
  const stateText = () => container.querySelector('[data-testid="start-vss-state"]')?.textContent ?? null;
  const button = () => container.querySelector<HTMLButtonElement>('[data-testid="start-vss-button"]');

  /** The screen's and the dialog's text never mention the LLM nor the AI Factory. */
  const noForbidden = () => {
    const dialog = document.body.querySelector('[data-testid="start-vss-confirm"]')?.textContent ?? "";
    const text = `${screen()?.textContent ?? ""} ${dialog}`;
    expect(text).not.toMatch(/llm/i);
    expect(text).not.toContain("AI Factory");
  };

  it("names the pause, the way back and when the switch happened", async () => {
    await render();
    expect(screen()).not.toBeNull();
    expect(screen()?.querySelector("h1")?.textContent).toBe("VSS is not running.");
    expect(screen()?.textContent).toContain("Live video analysis resumes when the box is switched back to VSS.");
    expect(screen()?.textContent).toContain("Since");
    expect(button()?.textContent).toBe("Start VSS");
    expect(stateText()).toBeNull();
    // The brand stays prominent above the pause.
    expect(screen()?.querySelector('img[alt="Scality"]')).not.toBeNull();
    expect(screen()?.textContent).toContain("ARTESCA × Pyramid × NVIDIA VSS");
    noForbidden();
  });

  it("omits the switch time when the record does not say one", async () => {
    await render({ ...LLM, updatedAt: null });
    expect(screen()?.textContent).not.toContain("Since");
  });

  it("asks for confirmation, then records the request with the page and tab, then shows it pending", async () => {
    await render();
    await act(async () => button()!.click());
    const dialog = document.body.querySelector('[data-testid="start-vss-confirm"]');
    expect(dialog?.querySelector("h2")?.textContent).toBe("Start VSS?");
    expect(dialog?.querySelector("p")?.textContent).toBe("It takes about 5 minutes to be ready.");
    noForbidden();
    expect(posts).toHaveLength(0);
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="start-vss-confirm-button"]')!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(posts).toEqual([{ body: { page: "/", tab: "0123456789abcdef" }, type: "application/json" }]);
    expect(stateText()).toBe("Start requested — VSS starts within a minute.");
    expect(button()).toBeNull();
  });

  it("cancel records nothing", async () => {
    await render();
    await act(async () => button()!.click());
    const cancel = [...document.body.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!;
    await act(async () => cancel.click());
    expect(posts).toHaveLength(0);
  });

  it.each([
    ["pending", {}, "Start requested — VSS starts within a minute.", false],
    ["started", {}, "VSS is starting…", false],
    ["refused", { message: "a switch is already running" }, "VSS could not be started: a switch is already running", true],
    ["failed", { message: "vss-rtvi-vlm not ready" }, "VSS could not be started: vss-rtvi-vlm not ready", true],
    ["refused", { message: "the LLM is serving 3 requests" }, "VSS could not be started.", true],
    ["failed", { message: "vllm did not stop" }, "VSS could not be started.", true],
    ["expired", {}, "VSS did not start — try again.", true],
  ] as const)("state %s %j: %s", async (state, extra, text, offersButton) => {
    answer = last(state, extra);
    await render();
    expect(container.querySelector('[data-testid="start-vss-panel"]')?.getAttribute("data-request-state")).toBe(state);
    expect(stateText()).toBe(text);
    expect(!!button()).toBe(offersButton);
    noForbidden();
  });

  it("a finished request older than the box's last switch to llm is history: no line, the button", async () => {
    await render({ ...LLM, updatedAt: "2026-12-01T11:00:00.000Z" });
    answer = last("failed", { message: "old failure" });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(stateText()).toBeNull();
    expect(button()).not.toBeNull();
  });
});

describe("BoxModeBanner gating", () => {
  it("kiosk: the full-screen notice with the brand, no Start VSS button and no links", () => {
    const markup = renderToStaticMarkup(<BoxModeBanner boxMode={LLM} kiosk={true} />);
    expect(markup).toContain("VSS is not running.");
    expect(markup).toContain("ARTESCA × Pyramid × NVIDIA VSS");
    expect(markup).not.toContain("Start VSS");
    expect(markup).not.toContain("<a ");
  });

  it("operator view and vss mode: nothing — Shell swaps in PausedScreen", () => {
    expect(renderToStaticMarkup(<BoxModeBanner boxMode={LLM} kiosk={false} />)).toBe("");
    expect(renderToStaticMarkup(<BoxModeBanner boxMode={null} kiosk={true} />)).toBe("");
  });
});

describe("requestLine", () => {
  it("falls back to a sentence when refused or failed carry no message", () => {
    expect(requestLine(last("refused").last, null).text).toBe("VSS could not be started.");
    expect(requestLine(last("failed").last, null).text).toBe("VSS could not be started.");
    expect(requestLine(null, null)).toEqual({ text: null, tone: "info", canStart: true });
  });
});
// @vitest-environment jsdom
//
// The Start-VSS banner: shown while the box is in any mode but vss, outside
// kiosk mode. The button asks for confirmation, then records the request; the
// banner then follows the request's state from GET /api/vss-request. The owner's
// wording is pinned here, and none of it mentions the LLM.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BoxMode } from "@/lib/box-mode-shared";
import type { VssRequestStatus } from "@/lib/vss-request-shared";

const kioskRef = { kiosk: false };
const modeRef: { value: BoxMode | null } = { value: null };
vi.mock("@/components/KioskProvider", () => ({ useKiosk: () => kioskRef }));
vi.mock("@/components/BoxModeProvider", () => ({ useBoxMode: () => modeRef.value }));
vi.mock("@/components/VisitBeacon", () => ({ tabId: () => "0123456789abcdef" }));

import { StartVssBanner, requestLine } from "@/components/StartVssBanner";

const LLM: BoxMode = { mode: "llm", updatedAt: "2026-12-01T09:00:00.000Z", source: "configmap", reason: null };
const AT = "2026-12-01T10:00:00.000Z";
const last = (state: NonNullable<VssRequestStatus["last"]>["state"], extra: Record<string, string> = {}): VssRequestStatus => ({
  pending: state === "pending" ? { id: "a1", requestedAt: AT } : null,
  last: { id: "a1", requestedAt: AT, state, updatedAt: AT, ...extra },
});

let answer: VssRequestStatus;
let posts: { body: unknown; type: string | null }[];

describe("StartVssBanner", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    kioskRef.kiosk = false;
    modeRef.value = LLM;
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

  async function render() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <StartVssBanner />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  const banner = () => container.querySelector<HTMLElement>('[data-testid="start-vss-banner"]');
  const stateText = () => container.querySelector('[data-testid="start-vss-state"]')?.textContent ?? null;
  const button = () => container.querySelector<HTMLButtonElement>('[data-testid="start-vss-button"]');

  /** The banner's and the dialog's text never mention the LLM. */
  const noLlm = () => {
    const dialog = document.body.querySelector('[data-testid="start-vss-confirm"]')?.textContent ?? "";
    expect(`${banner()?.textContent ?? ""} ${dialog}`).not.toMatch(/llm/i);
  };

  it("shows 'VSS is not running.' and the button in any mode but vss", async () => {
    for (const m of [LLM, { ...LLM, mode: "other" }]) {
      modeRef.value = m;
      await render();
      expect(container.querySelector("span.font-medium")?.textContent).toBe("VSS is not running.");
      expect(button()?.textContent).toBe("Start VSS");
      expect(stateText()).toBeNull();
      noLlm();
    }
  });

  it("renders nothing in vss mode, before the mode is known, or in kiosk mode", async () => {
    for (const m of [{ ...LLM, mode: "vss" }, null]) {
      modeRef.value = m;
      await render();
      expect(banner()).toBeNull();
    }
    modeRef.value = LLM;
    kioskRef.kiosk = true;
    await render();
    expect(banner()).toBeNull();
  });

  it("asks for confirmation, then records the request with the page and tab, then shows it pending", async () => {
    await render();
    await act(async () => button()!.click());
    const dialog = document.body.querySelector('[data-testid="start-vss-confirm"]');
    expect(dialog?.querySelector("h2")?.textContent).toBe("Start VSS?");
    expect(dialog?.querySelector("p")?.textContent).toBe("It takes about 5 minutes to be ready.");
    noLlm();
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
    expect(banner()?.dataset.requestState).toBe(state);
    expect(stateText()).toBe(text);
    expect(!!button()).toBe(offersButton);
    noLlm();
  });

  it("a finished request older than the box's last switch to llm is history: no line, the button", async () => {
    modeRef.value = { ...LLM, updatedAt: "2026-12-01T11:00:00.000Z" };
    answer = last("failed", { message: "old failure" });
    await render();
    expect(stateText()).toBeNull();
    expect(button()).not.toBeNull();
  });
});

describe("requestLine", () => {
  it("falls back to a sentence when refused or failed carry no message", () => {
    expect(requestLine(last("refused").last, null).text).toBe("VSS could not be started.");
    expect(requestLine(last("failed").last, null).text).toBe("VSS could not be started.");
    expect(requestLine(null, null)).toEqual({ text: null, tone: "info", canStart: true });
  });
});

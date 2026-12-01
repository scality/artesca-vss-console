// @vitest-environment jsdom
//
// VisitBeacon reports what the proxy cannot see: App Router navigations (not the
// first render, which the proxy counted as a full load) and, once a minute while
// the tab is visible, that it is still open.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";
import { usePathname } from "next/navigation";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { VisitBeacon, SEEN_EVERY_MS } from "@/components/VisitBeacon";

describe("VisitBeacon", () => {
  let container: HTMLDivElement;
  let root: Root;
  const beacon = vi.fn((url: string, body: string) => (void url, void body, true));
  const sent = () => beacon.mock.calls.map(([url, body]) => ({ url, ...JSON.parse(body) }));
  const at = (path: string) => {
    vi.mocked(usePathname).mockReturnValue(path);
    window.history.replaceState(null, "", path);
    act(() => root.render(<VisitBeacon />));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    beacon.mockClear();
    sessionStorage.clear();
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: beacon });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("reports nothing on the first render, then each navigation with one tab id", () => {
    at("/");
    expect(beacon).not.toHaveBeenCalled();
    at("/cameras");
    at("/cameras");
    at("/incidents");
    const s = sent();
    expect(s.map((x) => [x.event, x.page])).toEqual([["navigation", "/cameras"], ["navigation", "/incidents"]]);
    expect(s[0].url).toBe("/api/visits");
    expect(s[0].tab).toMatch(/^[0-9a-f]{16}$/);
    expect(s[1].tab).toBe(s[0].tab);
    expect(sessionStorage.getItem("console-tab")).toBe(s[0].tab);
  });

  it("reports the open page once a minute while visible, and not while hidden", () => {
    at("/incidents");
    act(() => vi.advanceTimersByTime(SEEN_EVERY_MS));
    expect(sent().map((x) => [x.event, x.page])).toEqual([["seen", "/incidents"]]);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    try {
      act(() => vi.advanceTimersByTime(SEEN_EVERY_MS * 3));
      expect(beacon).toHaveBeenCalledTimes(1);
    } finally {
      delete (document as { visibilityState?: string }).visibilityState;
    }
  });

  it("reports nothing from the sign-in page, which has no session, but the move from it", () => {
    at("/sign-in");
    at("/");
    act(() => vi.advanceTimersByTime(SEEN_EVERY_MS));
    window.history.replaceState(null, "", "/sign-in");
    act(() => vi.advanceTimersByTime(SEEN_EVERY_MS));
    // Sign-in moves to "/" with router.push: a navigation the proxy never sees. Then one seen of "/", none of /sign-in.
    expect(sent().map((x) => [x.event, x.page])).toEqual([["navigation", "/"], ["seen", "/"]]);
  });

  it("never throws when storage is unavailable", () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    try {
      at("/");
      at("/cameras");
      expect(beacon).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
  });
});

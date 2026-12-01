"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { newTabId, parseTabId } from "@/lib/visits";

const TAB_KEY = "console-tab";
/** How often an open, visible tab reports itself; the server keeps at most one line a minute per tab. */
export const SEEN_EVERY_MS = 60_000;

/** This tab's id: random, kept in sessionStorage so it survives a reload and dies with the tab. Also sent with a Start-VSS request. */
export function tabId(): string | null {
  try {
    const have = parseTabId(sessionStorage.getItem(TAB_KEY));
    if (have) return have;
    const id = newTabId();
    sessionStorage.setItem(TAB_KEY, id);
    return id;
  } catch {
    return null;
  }
}

function report(event: "navigation" | "seen", page: string): void {
  try {
    const tab = tabId();
    if (!tab) return;
    const body = JSON.stringify({ event, page, tab });
    if (typeof navigator.sendBeacon === "function" && navigator.sendBeacon("/api/visits", body)) return;
    void fetch("/api/visits", { method: "POST", body, keepalive: true }).catch(() => {});
  } catch {
    // the journal is never worth an error on the page
  }
}

/**
 * Tells the visit journal what the proxy cannot see: App Router navigations
 * (the proxy already counted the first, full load, so the first render reports
 * nothing) and, once a minute while the tab is visible, that it is still open.
 * Mounted in the root layout. Nothing is sent from the sign-in page, which has
 * no session to post with; the `router.push("/")` that follows a sign-in is a
 * navigation and is reported.
 */
export function VisitBeacon() {
  const pathname = usePathname();
  const last = useRef<string | null>(null);

  useEffect(() => {
    if (!pathname || pathname === "/sign-in") {
      last.current = pathname;
      return;
    }
    if (last.current !== null && last.current !== pathname) report("navigation", pathname);
    last.current = pathname;
  }, [pathname]);

  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const page = window.location.pathname;
      if (page !== "/sign-in") report("seen", page);
    }, SEEN_EVERY_MS);
    return () => clearInterval(id);
  }, []);

  return null;
}

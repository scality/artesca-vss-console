// The visit journal's classifier: which requests are a person looking at a page.
// Pure, and imported by the proxy, so nothing here may be server-only.
//
// The console is reached through an ssh tunnel and a kubectl port-forward, so
// every client address is loopback: nothing here reads an IP. What separates a
// person from a probe or a sibling app is the request itself: a browser sends
// `Sec-Fetch-*` headers and a `Mozilla/` user agent; kube-probe, curl and the AI
// Factory's server-side fetch (user agent `node`) send neither.
//
// Two sources feed the journal:
// - the proxy sees full page loads (`classifyVisit`, via "document");
// - the page itself reports App Router navigations and, once a minute while it
//   is visible, that it is still open (`VisitBeacon` -> `POST /api/visits`,
//   `classifyBeacon`). The proxy cannot see those: Next strips the `rsc` and
//   `next-router-prefetch` headers and the `_rsc` query before the proxy runs,
//   so to it a navigation, a prefetch and a `router.refresh()` look the same.

/** Every page of the console, plus the sign-in page. `tests/unit/visits.test.ts` pins it to `src/app/**\/page.tsx`. */
export const VISIT_PAGES: readonly string[] = [
  "/",
  "/about",
  "/agent",
  "/analytics",
  "/cameras",
  "/cameras/bindings",
  "/cameras/sources",
  "/chat",
  "/diagnostics",
  "/evidence",
  "/incidents",
  "/kvcache",
  "/logs",
  "/profiles",
  "/prompt",
  "/scenarios",
  "/search",
  "/secrets",
  "/settings",
  "/sign-in",
  "/sizing-studio",
  "/storage",
  "/test-footage",
  "/topology",
  "/tuning",
];

const PAGE_SET = new Set(VISIT_PAGES);

/** The page a path is, or `"other"` (a 404, a typo). Only these strings are ever stored, never the path. */
export function pageOf(pathname: string): string {
  const p = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return PAGE_SET.has(p) ? p : "other";
}

/** Paths a liveness or scrape probe uses. None of them is a page. */
const PROBE_PATHS = ["/api/health", "/healthz", "/livez", "/readyz", "/metrics"];

function isProbe(pathname: string): boolean {
  return PROBE_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"));
}

function isStatic(pathname: string): boolean {
  if (pathname.startsWith("/_next/") || pathname === "/_next") return true;
  // A last segment with an extension is a file: /favicon.ico, /monaco/vs/loader.js, /robots.txt.
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  return last.includes(".");
}

/**
 * Not a person, even with a browser-looking user agent: headless browsers
 * (Playwright, Puppeteer), crawlers, and link-preview fetchers.
 */
const AUTOMATION_UA = /headless|playwright|puppeteer|phantomjs|selenium|webdriver|lighthouse|bot\b|bot\/|crawler|spider|preview|slurp/i;

/**
 * A coarse family for a user agent, or `null` when it is not a person's
 * browser. Only this family is ever stored, never the user-agent string.
 */
export function uaFamily(ua: string | null | undefined): string | null {
  if (!ua || !ua.startsWith("Mozilla/")) return null;
  if (AUTOMATION_UA.test(ua)) return null;
  const browser = /Edg(A|iOS)?\//.test(ua)
    ? "edge"
    : /Firefox\/|FxiOS\//.test(ua)
      ? "firefox"
      : /Chrome\/|CriOS\/|Chromium\//.test(ua)
        ? "chrome"
        : /Safari\//.test(ua)
          ? "safari"
          : "other";
  const os = /iPhone|iPad|iPod/.test(ua)
    ? "ios"
    : /Android/.test(ua)
      ? "android"
      : /Mac OS X|Macintosh/.test(ua)
        ? "mac"
        : /Windows/.test(ua)
          ? "windows"
          : /Linux|X11|CrOS/.test(ua)
            ? "linux"
            : "other";
  return `${browser}/${os}`;
}

export interface HeaderReader {
  get(name: string): string | null;
}

export interface VisitRequest {
  method: string;
  pathname: string;
  headers: HeaderReader;
}

export type IgnoreReason = "method" | "static" | "probe" | "automation" | "api" | "prefetch" | "not-document";

export type VisitClass =
  | { kind: "view"; via: "document"; page: string; ua: string }
  | { kind: "ignore"; reason: IgnoreReason };

/**
 * Classifies one request as the proxy sees it. A page view is a GET of a page
 * with `Sec-Fetch-Dest: document`, or without `Sec-Fetch-Dest` and with
 * `Accept` naming `text/html`, from a person's browser. Order matters: the cheap
 * structural refusals (method, static file, probe) come before the user-agent
 * test, and that test before anything that trusts a browser header.
 */
export function classifyVisit(req: VisitRequest): VisitClass {
  const { method, pathname, headers } = req;
  if (method !== "GET") return { kind: "ignore", reason: "method" };
  if (isStatic(pathname)) return { kind: "ignore", reason: "static" };
  if (isProbe(pathname)) return { kind: "ignore", reason: "probe" };

  const ua = uaFamily(headers.get("user-agent"));
  if (!ua) return { kind: "ignore", reason: "automation" };

  if (pathname === "/api" || pathname.startsWith("/api/")) return { kind: "ignore", reason: "api" };

  const purpose = headers.get("sec-purpose") ?? headers.get("purpose") ?? "";
  if (/prefetch|prerender/i.test(purpose)) return { kind: "ignore", reason: "prefetch" };

  const page = pageOf(pathname);
  const dest = headers.get("sec-fetch-dest");
  if (dest) {
    return dest === "document"
      ? { kind: "view", via: "document", page, ua }
      : { kind: "ignore", reason: "not-document" };
  }
  const accept = headers.get("accept") ?? "";
  return accept.includes("text/html")
    ? { kind: "view", via: "document", page, ua }
    : { kind: "ignore", reason: "not-document" };
}

export type BeaconClass =
  | { kind: "view"; via: "navigation"; page: string; ua: string; tab: string }
  | { kind: "seen"; page: string; ua: string; tab: string }
  | { kind: "ignore"; reason: "automation" | "cross-site" | "invalid" };

/**
 * Classifies a `POST /api/visits` body sent by `VisitBeacon`:
 * `{ event: "navigation" | "seen", page, tab }`. Anything else, or anything
 * from other than a person's browser on this origin, is ignored.
 */
export function classifyBeacon(headers: HeaderReader, body: unknown): BeaconClass {
  const ua = uaFamily(headers.get("user-agent"));
  if (!ua) return { kind: "ignore", reason: "automation" };
  const site = headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return { kind: "ignore", reason: "cross-site" };
  if (!body || typeof body !== "object") return { kind: "ignore", reason: "invalid" };
  const { event, page, tab } = body as Record<string, unknown>;
  const tabId = typeof tab === "string" ? parseTabId(tab) : null;
  if (!tabId || typeof page !== "string" || !page.startsWith("/") || page.length > 200) {
    return { kind: "ignore", reason: "invalid" };
  }
  const p = pageOf(page.split("?")[0]);
  if (event === "navigation") return { kind: "view", via: "navigation", page: p, ua, tab: tabId };
  if (event === "seen") return { kind: "seen", page: p, ua, tab: tabId };
  return { kind: "ignore", reason: "invalid" };
}

const TAB_RE = /^[0-9a-f]{16}$/;

/** A tab id as `VisitBeacon` makes one (16 hex), or `null`. Random; it carries nothing else. */
export function parseTabId(value: string | undefined | null): string | null {
  return value && TAB_RE.test(value) ? value : null;
}

export function newTabId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

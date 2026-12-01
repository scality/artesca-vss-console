// The visit journal (src/lib/visits.ts, src/lib/visit-journal.ts,
// src/lib/visit-proxy.ts, GET and POST /api/visits): what counts as a person viewing a
// page, what the journal keeps, and what the summary route answers.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/lib/auth";
import { classifyVisit, classifyBeacon, pageOf, uaFamily, VISIT_PAGES, parseTabId, newTabId } from "@/lib/visits";
import {
  recordVisit,
  pruneVisits,
  summarizeVisits,
  resetVisitJournal,
  visitsDir,
  LINES_PER_MINUTE,
  type VisitLine,
} from "@/lib/visit-journal";
import { trackVisit } from "@/lib/visit-proxy";
import { GET, POST } from "@/app/api/visits/route";

const CHROME_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FIREFOX_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
const SAFARI_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
const EDGE_WIN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const HEADLESS =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36";

/** What Chrome sends when the address bar or a link opens a page. */
const DOC = { "user-agent": CHROME_MAC, "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none", accept: "text/html,application/xhtml+xml" };

function req(pathname: string, headers: Record<string, string>, method = "GET") {
  const h = new Headers(headers);
  return { method, pathname, headers: h };
}

describe("classifyVisit — a page view", () => {
  it("counts a top-level document load of a page", () => {
    expect(classifyVisit(req("/cameras", DOC))).toEqual({ kind: "view", via: "document", page: "/cameras", ua: "chrome/mac" });
  });

  it("counts a document load without Sec-Fetch headers when Accept names text/html", () => {
    expect(classifyVisit(req("/", { "user-agent": FIREFOX_LINUX, accept: "text/html,*/*" }))).toMatchObject({ kind: "view", via: "document", page: "/" });
  });

  it("counts a link from another app (cross-site) that opens a page", () => {
    expect(classifyVisit(req("/", { ...DOC, "sec-fetch-site": "cross-site" }))).toMatchObject({ kind: "view", via: "document" });
  });

  it("files an unknown path as page 'other', never the path", () => {
    expect(classifyVisit(req("/wp-admin/x", DOC))).toMatchObject({ kind: "view", page: "other" });
    expect(pageOf("/cameras/")).toBe("/cameras");
    expect(pageOf("/cameras/sources")).toBe("/cameras/sources");
    expect(pageOf("/nope")).toBe("other");
  });
});

describe("classifyVisit — not a page view", () => {
  it("ignores every method but GET", () => {
    expect(classifyVisit(req("/", DOC, "POST"))).toEqual({ kind: "ignore", reason: "method" });
    expect(classifyVisit(req("/", DOC, "HEAD"))).toEqual({ kind: "ignore", reason: "method" });
  });

  it("ignores Next internals and static files", () => {
    for (const p of ["/_next/static/chunks/a.js", "/_next/image", "/favicon.ico", "/monaco/vs/loader.js", "/robots.txt"]) {
      expect(classifyVisit(req(p, DOC))).toEqual({ kind: "ignore", reason: "static" });
    }
  });

  it("ignores health and metrics probes, even from a browser", () => {
    for (const p of ["/api/health/self", "/api/health/ready", "/healthz", "/metrics"]) {
      expect(classifyVisit(req(p, DOC))).toEqual({ kind: "ignore", reason: "probe" });
    }
    expect(classifyVisit(req("/api/health/self", { "user-agent": "kube-probe/1.33" }))).toEqual({ kind: "ignore", reason: "probe" });
  });

  it("ignores the AI Factory's and the console's own automation", () => {
    // The AI Factory's server-side fetch: user agent `node`, no Sec-Fetch, no Referer.
    expect(classifyVisit(req("/api/config-store/export", { "user-agent": "node", accept: "*/*" }))).toEqual({ kind: "ignore", reason: "automation" });
    expect(classifyVisit(req("/api/vss-status", { "user-agent": "node" }))).toEqual({ kind: "ignore", reason: "automation" });
    expect(classifyVisit(req("/", { "user-agent": "curl/8.7.1", accept: "text/html" }))).toEqual({ kind: "ignore", reason: "automation" });
    expect(classifyVisit(req("/", { "user-agent": "python-requests/2.32", accept: "text/html" }))).toEqual({ kind: "ignore", reason: "automation" });
    expect(classifyVisit(req("/", { accept: "text/html" }))).toEqual({ kind: "ignore", reason: "automation" });
    expect(classifyVisit(req("/", { ...DOC, "user-agent": HEADLESS }))).toEqual({ kind: "ignore", reason: "automation" });
    expect(classifyVisit(req("/", { ...DOC, "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" }))).toEqual({ kind: "ignore", reason: "automation" });
  });

  it("ignores every API call, a browser's included (a page's own polling is not a view)", () => {
    const h = { "user-agent": CHROME_MAC, "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin", referer: "http://localhost:8800/incidents" };
    expect(classifyVisit(req("/api/box-mode", h))).toEqual({ kind: "ignore", reason: "api" });
    expect(classifyVisit(req("/api/visits", { ...DOC }))).toEqual({ kind: "ignore", reason: "api" });
  });

  it("ignores browser speculative loads", () => {
    expect(classifyVisit(req("/cameras", { ...DOC, "sec-purpose": "prefetch;prerender" }))).toEqual({ kind: "ignore", reason: "prefetch" });
    expect(classifyVisit(req("/cameras", { ...DOC, purpose: "prefetch" }))).toEqual({ kind: "ignore", reason: "prefetch" });
  });

  it("ignores what the proxy sees of an App Router navigation, prefetch or refresh (Next strips their headers)", () => {
    // After Next strips `rsc` and `next-router-*`, all three arrive like this.
    const h = { "user-agent": CHROME_MAC, "sec-fetch-dest": "empty", "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin", accept: "*/*", referer: "http://localhost:8800/" };
    expect(classifyVisit(req("/cameras", h))).toEqual({ kind: "ignore", reason: "not-document" });
  });

  it("ignores non-document page fetches (an iframe, a JSON fetch)", () => {
    expect(classifyVisit(req("/", { ...DOC, "sec-fetch-dest": "iframe" }))).toEqual({ kind: "ignore", reason: "not-document" });
    expect(classifyVisit(req("/", { "user-agent": CHROME_MAC, accept: "application/json" }))).toEqual({ kind: "ignore", reason: "not-document" });
  });
});

describe("classifyBeacon — what VisitBeacon reports", () => {
  const TAB = "0123456789abcdef";
  const H = new Headers({ "user-agent": CHROME_MAC, "sec-fetch-site": "same-origin" });

  it("files a navigation as a view and an open tab as seen, with the tab id", () => {
    expect(classifyBeacon(H, { event: "navigation", page: "/cameras", tab: TAB })).toEqual({ kind: "view", via: "navigation", page: "/cameras", ua: "chrome/mac", tab: TAB });
    expect(classifyBeacon(H, { event: "seen", page: "/incidents?x=1", tab: TAB })).toEqual({ kind: "seen", page: "/incidents", ua: "chrome/mac", tab: TAB });
    expect(classifyBeacon(H, { event: "seen", page: "/nope", tab: TAB })).toMatchObject({ page: "other" });
  });

  it("ignores automation, other origins, and anything malformed", () => {
    expect(classifyBeacon(new Headers({ "user-agent": "curl/8" }), { event: "seen", page: "/", tab: TAB })).toEqual({ kind: "ignore", reason: "automation" });
    expect(classifyBeacon(new Headers({ "user-agent": HEADLESS }), { event: "seen", page: "/", tab: TAB })).toEqual({ kind: "ignore", reason: "automation" });
    expect(classifyBeacon(new Headers({ "user-agent": CHROME_MAC, "sec-fetch-site": "cross-site" }), { event: "seen", page: "/", tab: TAB })).toEqual({ kind: "ignore", reason: "cross-site" });
    for (const body of [null, "x", { event: "seen", page: "/" }, { event: "seen", page: "/", tab: "short" }, { event: "seen", page: "x", tab: TAB }, { event: "click", page: "/", tab: TAB }, { event: "seen", page: "/" + "a".repeat(300), tab: TAB }]) {
      expect(classifyBeacon(H, body)).toEqual({ kind: "ignore", reason: "invalid" });
    }
  });
});

describe("uaFamily", () => {
  it("keeps only a coarse browser/os family", () => {
    expect(uaFamily(CHROME_MAC)).toBe("chrome/mac");
    expect(uaFamily(FIREFOX_LINUX)).toBe("firefox/linux");
    expect(uaFamily(SAFARI_MAC)).toBe("safari/mac");
    expect(uaFamily(EDGE_WIN)).toBe("edge/windows");
  });
  it("is null for anything that is not a person's browser", () => {
    for (const ua of [null, "", "node", "curl/8", "kube-probe/1.33", "Go-http-client/1.1", "Prometheus/2.53", HEADLESS]) {
      expect(uaFamily(ua)).toBeNull();
    }
  });
});

describe("VISIT_PAGES", () => {
  it("is exactly the console's pages (src/app/**/page.tsx)", () => {
    const appDir = path.resolve(__dirname, "../../src/app");
    const found: string[] = [];
    const walk = (dir: string, route: string[]) => {
      for (const e of readdirSync(dir)) {
        const full = path.join(dir, e);
        if (statSync(full).isDirectory()) {
          if (e === "api") continue;
          walk(full, /^\(.*\)$/.test(e) ? route : [...route, e]);
        } else if (e === "page.tsx") {
          found.push("/" + route.join("/"));
        }
      }
    };
    walk(appDir, []);
    expect([...VISIT_PAGES].sort()).toEqual(found.sort());
  });
});

describe("tab id", () => {
  it("accepts only an id VisitBeacon would make", () => {
    const id = newTabId();
    expect(parseTabId(id)).toBe(id);
    expect(parseTabId("not-an-id")).toBeNull();
    expect(parseTabId(undefined)).toBeNull();
    expect(parseTabId(id + "00")).toBeNull();
  });
});

// ── journal ──────────────────────────────────────────────────────────────────

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "visits-"));
  resetVisitJournal();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const lines = (file: string): VisitLine[] =>
  readFileSync(path.join(dir, file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

describe("recordVisit", () => {
  it("appends a view to the month's file and logs it with scope 'visit'", async () => {
    const now = new Date("2026-12-01T10:00:00Z");
    await recordVisit({ kind: "view", via: "navigation", page: "/", ua: "chrome/mac", tab: "0123456789abcdef" }, { now, dir });
    expect(lines("2026-12.jsonl")).toEqual([
      { time: "2026-12-01T10:00:00.000Z", kind: "view", page: "/", via: "navigation", ua: "chrome/mac", tab: "0123456789abcdef" },
    ]);
    const logged = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("page view");
    expect(logged).toContain("visit");
  });

  it("writes 'seen' at most once a minute per tab, and never without an id", async () => {
    const t = (s: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, s));
    const tab = "0123456789abcdef";
    expect(await recordVisit({ kind: "seen", page: "/", ua: "chrome/mac", tab }, { now: t(0), dir })).not.toBeNull();
    expect(await recordVisit({ kind: "seen", page: "/", ua: "chrome/mac", tab }, { now: t(30), dir })).toBeNull();
    expect(await recordVisit({ kind: "seen", page: "/", ua: "chrome/mac", tab: "fedcba9876543210" }, { now: t(30), dir })).not.toBeNull();
    expect(await recordVisit({ kind: "seen", page: "/", ua: "chrome/mac" }, { now: t(31), dir })).toBeNull();
    expect(await recordVisit({ kind: "seen", page: "/", ua: "chrome/mac", tab }, { now: new Date(t(0).getTime() + 60_000), dir })).not.toBeNull();
    expect(lines("2026-12.jsonl")).toHaveLength(3);
  });

  it("caps lines per minute so a loop cannot fill the volume", async () => {
    const now = new Date("2026-12-01T10:00:00Z");
    for (let i = 0; i < LINES_PER_MINUTE; i++) {
      void recordVisit({ kind: "view", via: "document", page: "/", ua: "chrome/mac" }, { now, dir });
    }
    expect(await recordVisit({ kind: "view", via: "document", page: "/", ua: "chrome/mac" }, { now, dir })).toBeNull();
  });

  it("never throws and never rejects when the journal cannot be written", async () => {
    const file = path.join(dir, "a-file");
    writeFileSync(file, "x");
    const p = recordVisit({ kind: "view", via: "document", page: "/", ua: "chrome/mac" }, { dir: path.join(file, "visits") });
    await expect(p).resolves.toMatchObject({ page: "/" });
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("stores no IP, user-agent string, cookie or query string", async () => {
    const h = new Headers({ ...DOC, cookie: "next-auth.session-token=SECRET", "x-forwarded-for": "10.1.2.3" });
    vi.stubEnv("CONSOLE_DATA_DIR", dir);
    trackVisit({ method: "GET", nextUrl: { pathname: "/search" }, headers: h });
    await new Promise((r) => setTimeout(r, 50));
    vi.unstubAllEnvs();
    const j = path.join(dir, "visits");
    const text = readFileSync(path.join(j, readdirSync(j)[0]), "utf8");
    for (const leak of ["SECRET", "10.1.2.3", "Macintosh", "Chrome/131", "q="]) expect(text).not.toContain(leak);
  });
});

describe("visitsDir", () => {
  it("is under CONSOLE_DATA_DIR, the console-data volume", () => {
    vi.stubEnv("CONSOLE_DATA_DIR", "/data");
    expect(visitsDir()).toBe("/data/visits");
    vi.stubEnv("CONSOLE_DATA_DIR", "");
    expect(visitsDir()).toBe("/data/visits");
    vi.unstubAllEnvs();
  });
});

describe("pruneVisits — 12 months, like the AI Factory's audit", () => {
  it("removes whole months older than 12 before the current one, and nothing else", async () => {
    for (const f of ["2025-10.jsonl", "2025-11.jsonl", "2025-12.jsonl", "2026-12.jsonl", "notes.txt"]) writeFileSync(path.join(dir, f), "");
    const removed = await pruneVisits(dir, 12, new Date("2026-12-01T00:00:00Z"));
    expect(removed.sort()).toEqual(["2025-10.jsonl", "2025-11.jsonl"]);
    expect(readdirSync(dir).sort()).toEqual(["2025-12.jsonl", "2026-12.jsonl", "notes.txt"]);
  });
  it("never throws on a missing directory", async () => {
    await expect(pruneVisits(path.join(dir, "absent"))).resolves.toEqual([]);
  });
  it("runs on the first write of a day", async () => {
    writeFileSync(path.join(dir, "2024-01.jsonl"), "");
    await recordVisit({ kind: "view", via: "document", page: "/", ua: "chrome/mac" }, { now: new Date("2026-12-01T10:00:00Z"), dir });
    expect(readdirSync(dir)).toEqual(["2026-12.jsonl"]);
  });
});

// ── trackVisit (the proxy's call) ────────────────────────────────────────────

describe("trackVisit", () => {
  it("journals a person's page load, and nothing for automation", async () => {
    vi.stubEnv("CONSOLE_DATA_DIR", dir);
    expect(trackVisit({ method: "GET", nextUrl: { pathname: "/" }, headers: new Headers(DOC) })).toMatchObject({ kind: "view" });
    expect(trackVisit({ method: "GET", nextUrl: { pathname: "/api/config-store/export" }, headers: new Headers({ "user-agent": "node" }) })).toMatchObject({ kind: "ignore" });
    await new Promise((r) => setTimeout(r, 50));
    vi.unstubAllEnvs();
    expect(lines("visits/" + readdirSync(path.join(dir, "visits"))[0])).toEqual([expect.objectContaining({ kind: "view", page: "/", via: "document" })]);
  });

  it("never throws", () => {
    const bad = { method: "GET", nextUrl: { pathname: "/" }, headers: null as unknown as Headers };
    expect(trackVisit(bad)).toBeNull();
  });
});

// ── summary + route ──────────────────────────────────────────────────────────

function seed(file: string, ls: Partial<VisitLine>[]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, file), ls.map((l) => "\n" + JSON.stringify({ ua: "chrome/mac", ...l })).join("") + "\n{\"trunc");
}

describe("summarizeVisits", () => {
  const now = new Date("2026-12-02T12:00:00Z");

  it("counts views per day and per page, tabs, last view, and seen minutes", async () => {
    seed("2026-11.jsonl", [
      { time: "2026-11-25T09:00:00.000Z", kind: "view", page: "/", via: "document" }, // outside 7 days
      { time: "2026-11-30T09:00:00.000Z", kind: "view", page: "/", via: "document" },
      { time: "2026-11-30T09:01:00.000Z", kind: "view", page: "/cameras", via: "navigation", tab: "a" },
    ]);
    seed("2026-12.jsonl", [
      { time: "2026-12-02T08:00:00.000Z", kind: "view", page: "/cameras", via: "document" },
      { time: "2026-12-02T08:01:00.000Z", kind: "seen", page: "/cameras", tab: "b" },
      { time: "2026-12-02T08:02:00.000Z", kind: "seen", page: "/cameras", tab: "b" },
      { time: "2026-12-02T13:00:00.000Z", kind: "view", page: "/", via: "document" }, // in the future of `now`
    ]);
    const s = await summarizeVisits(7, { now, dir });
    expect(s.from).toBe("2026-11-26T00:00:00.000Z");
    expect(s.views).toBe(3);
    expect(s.tabs).toBe(2);
    expect(s.lastView).toEqual({ time: "2026-12-02T08:00:00.000Z", page: "/cameras", via: "document", ua: "chrome/mac" });
    expect(s.lastSeen).toEqual({ time: "2026-12-02T08:02:00.000Z", page: "/cameras" });
    expect(s.perDay).toHaveLength(7);
    expect(s.perDay.find((d) => d.date === "2026-11-30")).toEqual({ date: "2026-11-30", views: 2, tabs: 1, seenMinutes: 0 });
    expect(s.perDay.find((d) => d.date === "2026-12-02")).toEqual({ date: "2026-12-02", views: 1, tabs: 1, seenMinutes: 2 });
    expect(s.perPage).toEqual([
      { page: "/cameras", views: 2, lastView: "2026-12-02T08:00:00.000Z" },
      { page: "/", views: 1, lastView: "2026-11-30T09:00:00.000Z" },
    ]);
    expect(s.journal.files).toEqual(["2026-11.jsonl", "2026-12.jsonl"]);
  });

  it("is zero views on a journal that does not exist yet, and finds an older last view", async () => {
    expect((await summarizeVisits(7, { now, dir: path.join(dir, "absent") })).views).toBe(0);
    seed("2026-05.jsonl", [{ time: "2026-05-04T09:00:00.000Z", kind: "view", page: "/chat", via: "document" }]);
    const s = await summarizeVisits(7, { now, dir });
    expect(s.views).toBe(0);
    expect(s.lastView).toBeNull();
    expect(s.lastViewEver).toEqual({ time: "2026-05-04T09:00:00.000Z", page: "/chat" });
  });
});

describe("GET /api/visits", () => {
  const get = (q = "") => GET(new Request(`http://localhost:8800/api/visits${q}`));

  beforeEach(() => {
    vi.mocked(auth).mockResolvedValue({ user: { name: "op" } } as never);
    vi.stubEnv("CONSOLE_DATA_DIR", dir);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("needs a session", async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    expect((await get()).status).toBe(401);
  });

  it("defaults to 7 days and accepts up to 90", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.days).toBe(7);
    expect(body.perDay).toHaveLength(7);
    expect((await (await get("?days=90")).json()).perDay).toHaveLength(90);
  });

  it("refuses days outside 1..90", async () => {
    for (const q of ["?days=0", "?days=91", "?days=abc", "?days=1.5", "?days=-3"]) {
      expect((await get(q)).status).toBe(400);
    }
  });

  it("answers 503, never zeros, when the journal cannot be read", async () => {
    writeFileSync(path.join(dir, "visits"), "x"); // a file where the directory should be
    const res = await get();
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/visit journal unreadable/);
  });
});

describe("POST /api/visits", () => {
  const TAB = "0123456789abcdef";
  const post = (body: string, headers: Record<string, string> = { "user-agent": CHROME_MAC, "sec-fetch-site": "same-origin" }) =>
    POST(new Request("http://localhost:8800/api/visits", { method: "POST", body, headers }));

  beforeEach(() => {
    vi.mocked(auth).mockResolvedValue({ user: { name: "op" } } as never);
    vi.stubEnv("CONSOLE_DATA_DIR", dir);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("needs a session", async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    expect((await post(JSON.stringify({ event: "seen", page: "/", tab: TAB }))).status).toBe(401);
  });

  it("journals a navigation and a seen, and answers 204", async () => {
    expect((await post(JSON.stringify({ event: "navigation", page: "/cameras", tab: TAB }))).status).toBe(204);
    expect((await post(JSON.stringify({ event: "seen", page: "/cameras", tab: TAB }))).status).toBe(204);
    await new Promise((r) => setTimeout(r, 50));
    // The navigation stamps the tab as seen, so the seen in the same minute is not a second line.
    expect(lines("visits/" + readdirSync(path.join(dir, "visits"))[0])).toEqual([
      expect.objectContaining({ kind: "view", via: "navigation", page: "/cameras", tab: TAB, ua: "chrome/mac" }),
    ]);
  });

  it("answers 204 and journals nothing for junk, automation or an oversized body", async () => {
    expect((await post("not json")).status).toBe(204);
    expect((await post(JSON.stringify({ event: "seen", page: "/", tab: TAB }), { "user-agent": "curl/8" })).status).toBe(204);
    expect((await post(JSON.stringify({ event: "navigation", page: "/", tab: TAB, pad: "x".repeat(2000) }))).status).toBe(204);
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(path.join(dir, "visits"))).toBe(false);
  });
});

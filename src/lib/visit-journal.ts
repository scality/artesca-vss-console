// The visit journal: one JSON line per page view in the console's log, and the
// same line (plus "tab seen" lines) in a monthly JSONL file on the data volume.
// Views and Start-VSS request transitions also go to the access log in SQLite
// (`access-log.ts`) with the client address, which neither the log line nor the
// JSONL file carries. Imported by the proxy, so nothing here may be server-only.
//
// Fail-safe by construction: `recordVisit` never throws, never awaits on the
// request path, and a write that fails is logged at most once per ten minutes.
import { appendFile, mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { recordAccess, type AccessEntry } from "./access-log";
import type { ClientAddress } from "./client-address";

export interface VisitLine {
  /** ISO time. */
  time: string;
  kind: "view" | "seen";
  page: string;
  /** How a view arrived: a full load or a client-side navigation. Absent on `seen`. */
  via?: "document" | "navigation";
  /** Coarse browser family, e.g. `chrome/mac`. */
  ua: string;
  /** The tab id `VisitBeacon` keeps in sessionStorage; absent on a full page load, which the proxy sees before the page runs. */
  tab?: string;
}

/** `<CONSOLE_DATA_DIR>/visits` — on the PVC `console-data` in the cluster (`/data/visits`). */
export function visitsDir(): string {
  return join(process.env.CONSOLE_DATA_DIR?.trim() || "/data", "visits");
}

export const RETENTION_MONTHS = 12;
/** A "seen" line per tab at most this often. */
export const SEEN_INTERVAL_MS = 60_000;
/** Lines per minute across all tabs; above it lines are dropped, so a loop cannot fill the volume. */
export const LINES_PER_MINUTE = 600;

const MONTH_FILE = /^(\d{4})-(\d{2})\.jsonl$/;

export function monthFile(time: Date): string {
  return `${time.toISOString().slice(0, 7)}.jsonl`;
}

// ── process state ────────────────────────────────────────────────────────────

const lastSeen = new Map<string, number>();
let minute = 0;
let linesThisMinute = 0;
let dropped = 0;
let dirReady: string | null = null;
let lastWarn = 0;
let prunedDay: string | null = null;

/** Tests only. */
export function resetVisitJournal(): void {
  lastSeen.clear();
  minute = 0;
  linesThisMinute = 0;
  dropped = 0;
  dirReady = null;
  lastWarn = 0;
  prunedDay = null;
}

function isPretty(): boolean {
  if (process.env.LOG_PRETTY === "1") return true;
  if (process.env.LOG_PRETTY === "0") return false;
  return process.env.NODE_ENV !== "production";
}

/** Same shape as `logger.ts` emits, which the proxy cannot import (it is server-only). */
function logLine(level: "info" | "warn", msg: string, ctx: Record<string, unknown>): void {
  const write = level === "warn" ? console.warn : console.log;
  if (isPretty()) {
    write(`[${level}] [visit] ${msg} ${JSON.stringify(ctx)}`);
    return;
  }
  write(JSON.stringify({ level, scope: "visit", msg, ...ctx }));
}

function warnOnce(msg: string, err: unknown, now: number): void {
  if (now - lastWarn < 10 * 60_000) return;
  lastWarn = now;
  logLine("warn", msg, {
    time: new Date(now).toISOString(),
    dir: visitsDir(),
    error: err instanceof Error ? err.message : String(err),
  });
}

/** True when this tab's "seen" is due; records that it was. Never without an id: nothing to rate-limit by. */
function seenDue(tab: string | undefined, now: number): boolean {
  if (!tab) return false;
  const prev = lastSeen.get(tab);
  if (prev !== undefined && now - prev < SEEN_INTERVAL_MS) return false;
  if (lastSeen.size >= 5000) {
    for (const [k, t] of lastSeen) if (now - t >= SEEN_INTERVAL_MS) lastSeen.delete(k);
    if (lastSeen.size >= 5000) lastSeen.clear();
  }
  lastSeen.set(tab, now);
  return true;
}

function underCap(now: number): boolean {
  const m = Math.floor(now / 60_000);
  if (m !== minute) {
    if (dropped > 0) logLine("warn", "visit lines dropped", { time: new Date(now).toISOString(), dropped });
    minute = m;
    linesThisMinute = 0;
    dropped = 0;
  }
  if (linesThisMinute >= LINES_PER_MINUTE) {
    dropped++;
    return false;
  }
  linesThisMinute++;
  return true;
}

async function append(dir: string, line: VisitLine | VssRequestLine, now: Date): Promise<void> {
  if (dirReady !== dir) {
    await mkdir(dir, { recursive: true });
    dirReady = dir;
  }
  // Each line starts with a newline, so a fragment left by a full disk never joins the next line.
  await appendFile(join(dir, monthFile(now)), "\n" + JSON.stringify(line), "utf8");
  const day = now.toISOString().slice(0, 10);
  if (prunedDay !== day) {
    prunedDay = day;
    await pruneVisits(dir, RETENTION_MONTHS, now);
  }
}

export interface RecordInput {
  kind: "view" | "seen";
  page: string;
  via?: "document" | "navigation";
  ua: string;
  tab?: string;
  /** The client address (`client-address.ts`); stored in the access log only, never in the log line or the JSONL file. */
  address?: ClientAddress;
}

/**
 * Writes one access-log row on the next turn of the event loop, off the request
 * path. Never rejects; a failure is logged at most once per ten minutes.
 */
function storeAccess(entry: AccessEntry, now: Date): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(() => {
      try {
        recordAccess(entry, now);
      } catch (err) {
        warnOnce("access log write failed", err, now.getTime());
      }
      resolve();
    });
  });
}

/**
 * Journals one view or "seen". Returns at once; the write happens in the
 * background. Returns the line it wrote (for tests), or `null` when the line was
 * not due (a "seen" inside the minute) or over the per-minute cap.
 */
export function recordVisit(input: RecordInput, opts: { now?: Date; dir?: string } = {}): Promise<VisitLine | null> {
  try {
    const now = opts.now ?? new Date();
    const ms = now.getTime();
    if (input.kind === "seen" && !seenDue(input.tab, ms)) return Promise.resolve(null);
    if (input.kind === "view" && input.tab) lastSeen.set(input.tab, ms);
    if (!underCap(ms)) return Promise.resolve(null);

    const line: VisitLine = {
      time: now.toISOString(),
      kind: input.kind,
      page: input.page,
      ...(input.via ? { via: input.via } : {}),
      ua: input.ua,
      ...(input.tab ? { tab: input.tab } : {}),
    };
    if (line.kind === "view") logLine("info", "page view", { ...line });

    const dir = opts.dir ?? visitsDir();
    // An explicit `dir` is a test's journal-only override: the access log lives in
    // the console's database under CONSOLE_DATA_DIR, not beside an arbitrary dir.
    const stored =
      line.kind === "view" && opts.dir === undefined
        ? storeAccess(
            {
              time: line.time,
              kind: "view",
              page: line.page,
              via: line.via,
              ua: line.ua,
              tab: line.tab,
              address: input.address?.address,
              addressSource: input.address?.source,
            },
            now,
          )
        : Promise.resolve();
    const written = append(dir, line, now).then(
      () => line,
      (err) => {
        dirReady = null;
        warnOnce("visit journal write failed", err, ms);
        return line;
      },
    );
    return Promise.all([written, stored]).then(([l]) => l);
  } catch (err) {
    try {
      warnOnce("visit journal failed", err, Date.now());
    } catch {
      // nothing left to do
    }
    return Promise.resolve(null);
  }
}

/**
 * Removes monthly files older than `months` whole months before `now`'s month
 * (UTC): with 12 and now = 2026-12-01, 2025-12.jsonl stays and 2025-11.jsonl
 * goes. Never throws; returns the names removed.
 */
export async function pruneVisits(dir: string, months: number = RETENTION_MONTHS, now: Date = new Date()): Promise<string[]> {
  const removed: string[] = [];
  try {
    const floor = now.getUTCFullYear() * 12 + now.getUTCMonth() - months;
    for (const f of await readdir(dir)) {
      const m = MONTH_FILE.exec(f);
      if (!m || Number(m[1]) * 12 + Number(m[2]) - 1 >= floor) continue;
      await unlink(join(dir, f));
      removed.push(f);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (code !== "ENOENT" && code !== "ENOTDIR") warnOnce("visit journal prune failed", err, now.getTime());
  }
  return removed;
}

// ── Start-VSS requests ───────────────────────────────────────────────────────

/** One transition of a Start-VSS request (`src/lib/vss-request.ts`): who asked, and what the AI Factory answered. */
export interface VssRequestLine {
  time: string;
  kind: "vss-request";
  id: string;
  state: string;
  page?: string;
  tab?: string;
  ua?: string;
  runId?: string;
  message?: string;
}

/**
 * Journals one Start-VSS request transition: a `"scope":"visit"` log line and a
 * line in the monthly file, like a page view. Not rate-limited (a request has at
 * most three transitions) and, like `recordVisit`, never throws; resolves with the
 * line once written, or with it anyway when the write failed (logged once per ten minutes).
 */
export function recordVssRequest(
  entry: Omit<VssRequestLine, "time" | "kind">,
  opts: { now?: Date; dir?: string; address?: ClientAddress | null } = {},
): Promise<VssRequestLine | null> {
  try {
    const now = opts.now ?? new Date();
    const line: VssRequestLine = { time: now.toISOString(), kind: "vss-request", ...entry };
    for (const k of Object.keys(line) as (keyof VssRequestLine)[]) if (line[k] === undefined) delete line[k];
    logLine("info", "vss request", { ...line });
    const dir = opts.dir ?? visitsDir();
    // An explicit `dir` is a test's journal-only override (see `recordVisit`).
    const stored: Promise<unknown> =
      opts.dir !== undefined
        ? Promise.resolve()
        : (opts.address !== undefined ? Promise.resolve(opts.address) : requestAddress(line.state)).then((address) =>
            storeAccess(
              {
                time: line.time,
                kind: "vss-request",
                page: line.page,
                ua: line.ua,
                tab: line.tab,
                requestId: line.id,
                state: line.state,
                runId: line.runId,
                message: line.message,
                address: address?.address,
                addressSource: address?.source,
              },
              now,
            ),
          );
    const written = append(dir, line, now).then(
      () => line,
      (err) => {
        dirReady = null;
        warnOnce("visit journal write failed", err, now.getTime());
        return line;
      },
    );
    return Promise.all([written, stored]).then(([l]) => l);
  } catch (err) {
    try {
      warnOnce("visit journal failed", err, Date.now());
    } catch {
      // nothing left to do
    }
    return Promise.resolve(null);
  }
}

/**
 * The address of the request that made a Start-VSS transition: read from the
 * current request's headers (`next/headers`), so the request handlers pass
 * nothing. `null` outside a request, and for `expired`, which whatever request
 * read the list first only observed — its address is not the requester's.
 */
async function requestAddress(state: string): Promise<ClientAddress | null> {
  if (state === "expired") return null;
  try {
    const [{ headers }, { clientAddress }] = await Promise.all([import("next/headers"), import("./client-address")]);
    return clientAddress(await headers());
  } catch {
    return null;
  }
}

// ── reading ──────────────────────────────────────────────────────────────────

export interface VisitSummary {
  days: number;
  from: string;
  to: string;
  views: number;
  /** Distinct tabs (`VisitBeacon` ids) with a navigation or a "seen" in the window. */
  tabs: number;
  lastView: { time: string; page: string; via?: string; ua: string } | null;
  /** The latest page view in the whole journal (12 months), when none falls in the window. */
  lastViewEver: { time: string; page: string } | null;
  lastSeen: { time: string; page: string } | null;
  perDay: { date: string; views: number; tabs: number; seenMinutes: number }[];
  perPage: { page: string; views: number; lastView: string }[];
  /** Start-VSS request transitions in the window, newest first (at most 50). */
  vssRequests: Omit<VssRequestLine, "kind">[];
  journal: { dir: string; files: string[] };
}

function parseLines(text: string): VisitLine[] {
  const out: VisitLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const v = JSON.parse(raw) as VisitLine;
      if ((v.kind === "view" || v.kind === "seen") && typeof v.time === "string" && typeof v.page === "string") out.push(v);
    } catch {
      // a fragment from a failed write
    }
  }
  return out;
}

function parseVssRequestLines(text: string): VssRequestLine[] {
  const out: VssRequestLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.includes('"vss-request"')) continue;
    try {
      const v = JSON.parse(raw) as VssRequestLine;
      if (v.kind === "vss-request" && typeof v.time === "string" && typeof v.id === "string" && typeof v.state === "string") out.push(v);
    } catch {
      // a fragment from a failed write
    }
  }
  return out;
}

async function listMonthFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => MONTH_FILE.test(f)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Views per day and per page over the last `days` UTC days, today included. Throws only when the journal cannot be read. */
export async function summarizeVisits(days: number, opts: { now?: Date; dir?: string } = {}): Promise<VisitSummary> {
  const now = opts.now ?? new Date();
  const dir = opts.dir ?? visitsDir();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const start = new Date(today - (days - 1) * 86_400_000);
  const fromIso = start.toISOString();

  const all = await listMonthFiles(dir);
  const firstMonth = monthFile(start);
  const inWindow = all.filter((f) => f >= firstMonth && f <= monthFile(now));

  const perDay = new Map<string, { views: number; tabs: Set<string>; seen: Set<string> }>();
  for (let i = 0; i < days; i++) {
    perDay.set(new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10), { views: 0, tabs: new Set(), seen: new Set() });
  }
  const perPage = new Map<string, { views: number; lastView: string }>();
  const tabs = new Set<string>();
  let views = 0;
  let lastView: VisitSummary["lastView"] = null;
  let lastSeen: VisitSummary["lastSeen"] = null;
  const vssRequests: VssRequestLine[] = [];

  for (const f of inWindow) {
    const text = await readFile(join(dir, f), "utf8");
    for (const r of parseVssRequestLines(text)) {
      if (r.time >= fromIso && r.time <= now.toISOString()) vssRequests.push(r);
    }
    for (const v of parseLines(text)) {
      if (v.time < fromIso || v.time > now.toISOString()) continue;
      const day = perDay.get(v.time.slice(0, 10));
      if (!day) continue;
      if (v.tab) {
        tabs.add(v.tab);
        day.tabs.add(v.tab);
      }
      if (v.kind === "seen") {
        day.seen.add(`${v.tab ?? "-"}@${v.time.slice(0, 16)}`);
        if (!lastSeen || v.time > lastSeen.time) lastSeen = { time: v.time, page: v.page };
        continue;
      }
      views++;
      day.views++;
      const p = perPage.get(v.page) ?? { views: 0, lastView: v.time };
      p.views++;
      if (v.time > p.lastView) p.lastView = v.time;
      perPage.set(v.page, p);
      if (!lastView || v.time > lastView.time) lastView = { time: v.time, page: v.page, ...(v.via ? { via: v.via } : {}), ua: v.ua };
    }
  }

  let lastViewEver: VisitSummary["lastViewEver"] = lastView ? { time: lastView.time, page: lastView.page } : null;
  if (!lastViewEver) {
    for (const f of all.filter((x) => x < firstMonth).reverse()) {
      for (const v of parseLines(await readFile(join(dir, f), "utf8"))) {
        if (v.kind === "view" && (!lastViewEver || v.time > lastViewEver.time)) lastViewEver = { time: v.time, page: v.page };
      }
      if (lastViewEver) break;
    }
  }

  return {
    days,
    from: fromIso,
    to: now.toISOString(),
    views,
    tabs: tabs.size,
    lastView,
    lastViewEver,
    lastSeen,
    perDay: [...perDay].map(([date, d]) => ({ date, views: d.views, tabs: d.tabs.size, seenMinutes: d.seen.size })),
    perPage: [...perPage]
      .map(([page, p]) => ({ page, views: p.views, lastView: p.lastView }))
      .sort((a, b) => b.views - a.views || a.page.localeCompare(b.page)),
    vssRequests: vssRequests
      .sort((a, b) => b.time.localeCompare(a.time))
      .slice(0, 50)
      .map(({ kind: _kind, ...rest }) => rest),
    journal: { dir, files: inWindow },
  };
}

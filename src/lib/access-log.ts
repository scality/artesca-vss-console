// The access log: every page view and every Start-VSS request transition, with
// the client address, in SQLite (`console_access` in `console-data.db`, PVC
// `console-data`). Read by `/access` through `GET /api/access`.
//
// Written by the visit journal (`visit-journal.ts`), which the proxy imports, so
// nothing here may be server-only; it opens its own connection to the console's
// file (`db-file.ts`). Bounded on every write: rows older than 90 days go, and
// at most the newest 50,000 rows stay (ids are AUTOINCREMENT, so never reused:
// `id > newest - 50,000` is exactly the newest 50,000).
import type Database from "better-sqlite3";
import { consoleDbPath, openConsoleDb } from "./db-file";
import type { AddressSource } from "./client-address";

export const ACCESS_RETENTION_DAYS = 90;
export const ACCESS_MAX_ROWS = 50_000;
const DAY_MS = 86_400_000;

export interface AccessEntry {
  /** ISO time. */
  time: string;
  kind: "view" | "vss-request";
  page?: string | null;
  /** A view: `document` (a full load) or `navigation` (in-app). */
  via?: string | null;
  /** Coarse browser family, e.g. `chrome/windows`. */
  ua?: string | null;
  tab?: string | null;
  /** A Start-VSS request: its id, the state it moved to, the AI Factory's run id and message. */
  requestId?: string | null;
  state?: string | null;
  runId?: string | null;
  message?: string | null;
  address?: string | null;
  addressSource?: AddressSource | null;
}

export interface AccessRow {
  id: number;
  time: string;
  kind: "view" | "vss-request";
  page: string | null;
  via: string | null;
  ua: string | null;
  tab: string | null;
  requestId: string | null;
  state: string | null;
  runId: string | null;
  message: string | null;
  address: string | null;
  addressSource: AddressSource | null;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS console_access (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    time           TEXT NOT NULL,
    kind           TEXT NOT NULL,
    page           TEXT,
    via            TEXT,
    ua             TEXT,
    tab            TEXT,
    request_id     TEXT,
    state          TEXT,
    run_id         TEXT,
    message        TEXT,
    address        TEXT,
    address_source TEXT
  );
  CREATE INDEX IF NOT EXISTS console_access_by_time ON console_access (time);
`;

let conn: { file: string; db: Database.Database } | null = null;

function db(): Database.Database {
  const file = consoleDbPath();
  if (conn && conn.file === file && conn.db.open) return conn.db;
  try {
    conn?.db.close();
  } catch {
    // already closed
  }
  const d = openConsoleDb(file);
  d.exec(SCHEMA);
  conn = { file, db: d };
  return d;
}

/** Tests only: drop the cached connection. */
export function closeAccessLog(): void {
  try {
    conn?.db.close();
  } catch {
    // already closed
  }
  conn = null;
}

/** Removes rows past 90 days and beyond the newest 50,000. Returns how many went. */
export function pruneAccess(now: Date = new Date(), d: Database.Database = db()): number {
  const cutoff = new Date(now.getTime() - ACCESS_RETENTION_DAYS * DAY_MS).toISOString();
  let removed = d.prepare("DELETE FROM console_access WHERE time < ?").run(cutoff).changes;
  const newest = d.prepare("SELECT MAX(id) AS id FROM console_access").get() as { id: number | null };
  if (newest.id !== null) {
    removed += d.prepare("DELETE FROM console_access WHERE id <= ?").run(newest.id - ACCESS_MAX_ROWS).changes;
  }
  return removed;
}

/** Inserts one row and prunes. Synchronous; throws on a database error (callers catch). Returns the row id. */
export function recordAccess(entry: AccessEntry, now: Date = new Date()): number {
  const d = db();
  const id = d
    .prepare(
      `INSERT INTO console_access (time, kind, page, via, ua, tab, request_id, state, run_id, message, address, address_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.time,
      entry.kind,
      entry.page ?? null,
      entry.via ?? null,
      entry.ua ?? null,
      entry.tab ?? null,
      entry.requestId ?? null,
      entry.state ?? null,
      entry.runId ?? null,
      entry.message ?? null,
      entry.address ?? null,
      entry.addressSource ?? null,
    ).lastInsertRowid;
  pruneAccess(now, d);
  return Number(id);
}

export interface AccessQuery {
  /** Rows at or after this time. */
  since: Date;
  /** Only Start-VSS request transitions. */
  vssOnly?: boolean;
  /** Leave out views of this page (the access page's own). */
  hidePage?: string | null;
  limit?: number;
}

export interface AccessList {
  rows: AccessRow[];
  /** Rows matching the filters, before `limit`. */
  total: number;
}

interface DbRow {
  id: number;
  time: string;
  kind: "view" | "vss-request";
  page: string | null;
  via: string | null;
  ua: string | null;
  tab: string | null;
  request_id: string | null;
  state: string | null;
  run_id: string | null;
  message: string | null;
  address: string | null;
  address_source: AddressSource | null;
}

/** Matching rows, newest first. */
export function listAccess(q: AccessQuery): AccessList {
  const d = db();
  const where = ["time >= ?"];
  const args: (string | number)[] = [q.since.toISOString()];
  if (q.vssOnly) where.push("kind = 'vss-request'");
  if (q.hidePage) {
    where.push("NOT (kind = 'view' AND page IS ?)");
    args.push(q.hidePage);
  }
  const clause = where.join(" AND ");
  const total = (d.prepare(`SELECT COUNT(*) AS n FROM console_access WHERE ${clause}`).get(...args) as { n: number }).n;
  const limit = Math.max(1, Math.min(q.limit ?? 1000, 5000));
  const rows = d
    .prepare(`SELECT * FROM console_access WHERE ${clause} ORDER BY time DESC, id DESC LIMIT ?`)
    .all(...args, limit) as DbRow[];
  return {
    total,
    rows: rows.map((r) => ({
      id: r.id,
      time: r.time,
      kind: r.kind,
      page: r.page,
      via: r.via,
      ua: r.ua,
      tab: r.tab,
      requestId: r.request_id,
      state: r.state,
      runId: r.run_id,
      message: r.message,
      address: r.address,
      addressSource: r.address_source,
    })),
  };
}

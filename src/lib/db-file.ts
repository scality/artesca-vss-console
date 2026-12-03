// The console's SQLite file (`$CONSOLE_DATA_DIR/console-data.db`, on PVC
// `console-data`) and how every connection to it is opened. Not server-only: the
// access log (`access-log.ts`) is written from the proxy as well as from route
// handlers, and opens its own connection through here; `db.ts` opens the main one.
import Database from "better-sqlite3";
import * as path from "path";
import * as fs from "fs";

export function consoleDbPath(): string {
  const dir = process.env.CONSOLE_DATA_DIR ?? "/data";
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "console-data.db");
}

/** A connection with the console's pragmas: WAL, so several connections (and the reconcile-agent pod) share the file. */
export function openConsoleDb(file: string = consoleDbPath()): Database.Database {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  return db;
}

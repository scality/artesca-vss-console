// A person's request to switch the box from the LLM back to VSS.
//
// The console never switches the box: the AI Factory's GPU switch is the one
// implementation, and the only writer of the mode record. A person presses
// "Start VSS" (StartVssPanel on the PausedScreen), which records a request here; the AI Factory's
// server polls `GET /api/vss-request`, runs its switch, and acknowledges through
// `POST /api/vss-request/<id>/ack`. A human button rather than a switch on page
// views, because a tab left open must never cut the LLM other users rely on.
//
// One JSON file on the data volume (`<CONSOLE_DATA_DIR>/vss-request.json`),
// written atomically (temp file + rename) under the cross-process file lock the
// config store uses (src/lib/file-lock.ts): concurrent presses, the AI
// Factory's acknowledgement and a rolling update's second pod all
// read-modify-write the same file. The newest requests are kept (at most KEEP),
// so an acknowledgement for an older id still finds it. Every transition is
// also a `kind: "vss-request"` line in the visit journal.

import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { withFileLock } from "@/lib/file-lock";
import { recordVssRequest } from "@/lib/visit-journal";
import {
  VSS_REQUEST_TTL_MS,
  type VssRequestState,
  type VssRequestAck,
  type VssRequestView,
  type VssRequestStatus,
} from "@/lib/vss-request-shared";

export {
  VSS_REQUEST_TTL_MS,
  ACK_STATES,
  type VssRequestState,
  type VssRequestAck,
  type VssRequestView,
  type VssRequestStatus,
} from "@/lib/vss-request-shared";

/** Requests kept in the file, newest first. */
export const KEEP = 20;

/**
 * The only transitions an acknowledgement may make. `pending` → `expired` is
 * not here: time makes it, not the AI Factory.
 */
export const TRANSITIONS: Readonly<Record<VssRequestState, readonly VssRequestAck[]>> = {
  pending: ["started", "refused"],
  started: ["done", "failed"],
  refused: [],
  done: [],
  failed: [],
  expired: [],
};

export interface StoredVssRequest {
  id: string;
  requestedAt: string;
  state: VssRequestState;
  updatedAt: string;
  /** The page the button was pressed on (one of the visit journal's pages). */
  page?: string;
  /** The visit journal's per-tab id. */
  tab?: string;
  /** Coarse browser family, as the visit journal stores it. */
  ua?: string;
  runId?: string;
  message?: string;
}

interface RequestDoc {
  requests: StoredVssRequest[];
}

export class VssRequestFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VssRequestFileError";
  }
}

/** `<CONSOLE_DATA_DIR>/vss-request.json` — `/data/vss-request.json` on PVC `console-data`. */
export function vssRequestFile(): string {
  return path.join(process.env.CONSOLE_DATA_DIR?.trim() || "/data", "vss-request.json");
}

export function newRequestId(): string {
  return randomBytes(8).toString("hex");
}

const ID_RE = /^[0-9a-f]{16}$/;
export function isRequestId(v: string): boolean {
  return ID_RE.test(v);
}

/** What the routes return for a request: the stored record without the browser family. */
export function viewOf(r: StoredVssRequest): VssRequestView {
  const { ua: _ua, ...rest } = r;
  return rest;
}

const STATES: readonly VssRequestState[] = ["pending", "started", "refused", "done", "failed", "expired"];

/** A missing file is no request. A file that does not parse is an error, never "no request". */
async function readDoc(file: string): Promise<RequestDoc> {
  let body: string;
  try {
    body = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { requests: [] };
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new VssRequestFileError(`${file} is not JSON`);
  }
  const list = (raw as { requests?: unknown } | null)?.requests;
  if (!Array.isArray(list)) throw new VssRequestFileError(`${file}: no requests list`);
  const requests = list.filter(
    (r): r is StoredVssRequest =>
      !!r &&
      typeof r === "object" &&
      typeof (r as StoredVssRequest).id === "string" &&
      typeof (r as StoredVssRequest).requestedAt === "string" &&
      STATES.includes((r as StoredVssRequest).state),
  );
  return { requests };
}

async function writeDocAtomic(file: string, doc: RequestDoc): Promise<void> {
  const tmp = `${file}.tmp.${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o640 });
  await fs.rename(tmp, file);
}

function isDue(r: StoredVssRequest, now: number): boolean {
  return r.state === "pending" && now - Date.parse(r.requestedAt) >= VSS_REQUEST_TTL_MS;
}

/** Marks every pending request older than the TTL `expired`, in place. Returns those it changed. */
function expire(doc: RequestDoc, now: number): StoredVssRequest[] {
  const changed: StoredVssRequest[] = [];
  for (const r of doc.requests) {
    if (!isDue(r, now)) continue;
    r.state = "expired";
    r.updatedAt = new Date(Date.parse(r.requestedAt) + VSS_REQUEST_TTL_MS).toISOString();
    changed.push(r);
  }
  return changed;
}

async function journal(rs: StoredVssRequest[]): Promise<void> {
  for (const r of rs) {
    await recordVssRequest({
      id: r.id,
      state: r.state,
      ...(r.state === "pending" ? { page: r.page, tab: r.tab, ua: r.ua } : {}),
      runId: r.runId,
      message: r.message,
    });
  }
}

function statusOf(doc: RequestDoc): VssRequestStatus {
  const newest = doc.requests[0] ?? null;
  return {
    pending: newest && newest.state === "pending" ? { id: newest.id, requestedAt: newest.requestedAt } : null,
    last: newest
      ? {
          id: newest.id,
          requestedAt: newest.requestedAt,
          state: newest.state,
          updatedAt: newest.updatedAt,
          ...(newest.runId !== undefined ? { runId: newest.runId } : {}),
          ...(newest.message !== undefined ? { message: newest.message } : {}),
        }
      : null,
  };
}

/**
 * `{ pending, last }` for `GET /api/vss-request`. Reads without the lock; takes it
 * only when a pending request has passed its 10 minutes and must be marked
 * `expired` (and journalled) once.
 */
export async function readVssRequests(opts: { file?: string; now?: () => number } = {}): Promise<VssRequestStatus> {
  const file = opts.file ?? vssRequestFile();
  const now = opts.now ?? Date.now;
  const doc = await readDoc(file);
  if (!doc.requests.some((r) => isDue(r, now()))) return statusOf(doc);
  const { status, changed } = await withFileLock(file, async () => {
    const fresh = await readDoc(file);
    const changed = expire(fresh, now());
    if (changed.length > 0) await writeDocAtomic(file, fresh);
    return { status: statusOf(fresh), changed };
  });
  await journal(changed);
  return status;
}

/**
 * Records a request, or returns the one still pending (idempotent: a second
 * press, another tab, a retry). The caller has already checked the mode.
 */
export async function createVssRequest(
  meta: { page?: string; tab?: string; ua?: string },
  opts: { file?: string; now?: () => number } = {},
): Promise<{ created: boolean; request: StoredVssRequest }> {
  const file = opts.file ?? vssRequestFile();
  const now = opts.now ?? Date.now;
  const { result, changed } = await withFileLock(file, async () => {
    const doc = await readDoc(file);
    const changed = expire(doc, now());
    const newest = doc.requests[0];
    if (newest && newest.state === "pending") {
      if (changed.length > 0) await writeDocAtomic(file, doc);
      return { result: { created: false, request: newest }, changed };
    }
    const at = new Date(now()).toISOString();
    const request: StoredVssRequest = {
      id: newRequestId(),
      requestedAt: at,
      state: "pending",
      updatedAt: at,
      ...(meta.page ? { page: meta.page } : {}),
      ...(meta.tab ? { tab: meta.tab } : {}),
      ...(meta.ua ? { ua: meta.ua } : {}),
    };
    doc.requests = [request, ...doc.requests].slice(0, KEEP);
    await writeDocAtomic(file, doc);
    return { result: { created: true, request }, changed: [...changed, request] };
  });
  await journal(changed);
  return result;
}

export type AckResult =
  | { ok: true; request: StoredVssRequest }
  | { ok: false; status: 404; error: string }
  | { ok: false; status: 409; error: string; request: StoredVssRequest };

/** The AI Factory's acknowledgement. Only the transitions in TRANSITIONS are allowed. */
export async function ackVssRequest(
  id: string,
  ack: { state: VssRequestAck; runId?: string; message?: string },
  opts: { file?: string; now?: () => number } = {},
): Promise<AckResult> {
  const file = opts.file ?? vssRequestFile();
  const now = opts.now ?? Date.now;
  const { result, changed } = await withFileLock(file, async () => {
    const doc = await readDoc(file);
    const changed = expire(doc, now());
    const r = doc.requests.find((x) => x.id === id);
    let result: AckResult;
    if (!r) {
      result = { ok: false, status: 404, error: `no request ${id}` };
    } else if (!TRANSITIONS[r.state].includes(ack.state)) {
      result = { ok: false, status: 409, error: `request ${id} is ${r.state}; it cannot become ${ack.state}`, request: r };
    } else {
      r.state = ack.state;
      r.updatedAt = new Date(now()).toISOString();
      if (ack.runId !== undefined) r.runId = ack.runId;
      if (ack.message !== undefined) r.message = ack.message;
      changed.push(r);
      result = { ok: true, request: r };
    }
    if (changed.length > 0) await writeDocAtomic(file, doc);
    return { result, changed };
  });
  await journal(changed);
  return result;
}

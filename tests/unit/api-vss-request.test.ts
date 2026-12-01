// The Start-VSS request: a person asks (POST /api/vss-request), the AI Factory
// polls (GET) and acknowledges (POST /api/vss-request/<id>/ack). The console
// switches nothing. Every transition and refusal, the expiry, the file lock and
// the visit-journal line.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, writeFile, mkdir } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/kiosk-server", () => ({ rejectIfKiosk: vi.fn(async () => null) }));
vi.mock("@/lib/box-mode", () => ({ getBoxMode: vi.fn() }));

import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { rejectIfKiosk } from "@/lib/kiosk-server";
import { getBoxMode } from "@/lib/box-mode";
import { resetVisitJournal, summarizeVisits } from "@/lib/visit-journal";
import type { StoredVssRequest } from "@/lib/vss-request";
import { GET, POST } from "@/app/api/vss-request/route";
import { POST as ACK } from "@/app/api/vss-request/[id]/ack/route";

const CHROME_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const T0 = new Date("2026-12-01T10:00:00.000Z");
const TAB = "0123456789abcdef";

let dir: string;
const file = () => path.join(dir, "vss-request.json");

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "vss-request-"));
  process.env.CONSOLE_DATA_DIR = dir;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  resetVisitJournal();
  vi.mocked(auth).mockReset().mockResolvedValue({ user: { name: "console-operator" } } as never);
  vi.mocked(rejectIfKiosk).mockReset().mockResolvedValue(null);
  vi.mocked(getBoxMode).mockReset().mockResolvedValue({ mode: "llm", updatedAt: null, source: "configmap", reason: null });
});
afterEach(async () => {
  vi.useRealTimers();
  delete process.env.CONSOLE_DATA_DIR;
  await rm(dir, { recursive: true, force: true });
});

const ask = (body: unknown = {}, headers: Record<string, string> = {}) =>
  POST(
    new NextRequest("http://console/api/vss-request", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": CHROME_MAC, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
const status = async () => (await GET()).json();
const ack = (id: string, body: unknown, type = "application/json") =>
  ACK(
    new NextRequest(`http://console/api/vss-request/${id}/ack`, {
      method: "POST",
      headers: { "content-type": type, "user-agent": "node" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
const created = async () => ((await (await ask({ page: "/cameras", tab: TAB })).json()) as { request: StoredVssRequest }).request;

/** The journal's vss-request lines, oldest first. */
async function journalLines(): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(dir, "visits", "2026-12.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.kind === "vss-request");
}

/** Put one request in a given state straight into the file. */
async function seed(state: StoredVssRequest["state"], id = "aaaaaaaaaaaaaaaa"): Promise<string> {
  const at = T0.toISOString();
  await writeFile(file(), JSON.stringify({ requests: [{ id, requestedAt: at, state, updatedAt: at }] }));
  return id;
}

describe("POST /api/vss-request — a person asks for VSS", () => {
  it("records a pending request: 202 { request } with a 16-hex id, the page and tab as the journal keeps them", async () => {
    const res = await ask({ page: "/cameras?x=1", tab: TAB });
    expect(res.status).toBe(202);
    const { request } = await res.json();
    expect(request).toEqual({ id: expect.stringMatching(/^[0-9a-f]{16}$/), requestedAt: T0.toISOString(), updatedAt: T0.toISOString(), state: "pending", page: "/cameras", tab: TAB });
    const stored = JSON.parse(await readFile(file(), "utf8"));
    expect(stored.requests[0]).toMatchObject({ id: request.id, state: "pending", ua: "chrome/mac" });
  });

  it("takes {} and drops a page or tab that is not one the journal would keep", async () => {
    const a = await ask({});
    expect(a.status).toBe(202);
    expect((await a.json()).request).not.toHaveProperty("page");
    await seed("done", "bbbbbbbbbbbbbbbb");
    const b = await (await ask({ page: "/etc/passwd", tab: "not-a-tab" })).json();
    expect(b.request.page).toBe("other");
    expect(b.request).not.toHaveProperty("tab");
  });

  it("is idempotent while a request is pending: 200 with the same request, one record", async () => {
    const first = await created();
    vi.setSystemTime(new Date(T0.getTime() + 60_000));
    const again = await ask({ page: "/topology" });
    expect(again.status).toBe(200);
    expect((await again.json()).request.id).toBe(first.id);
    expect(JSON.parse(await readFile(file(), "utf8")).requests).toHaveLength(1);
  });

  it("refuses with 409 already-vss when the mode record says vss, and records nothing", async () => {
    vi.mocked(getBoxMode).mockResolvedValue({ mode: "vss", updatedAt: null, source: "absent", reason: null });
    const res = await ask();
    expect([res.status, await res.json()]).toEqual([409, { error: "already-vss" }]);
    await expect(readFile(file(), "utf8")).rejects.toThrow();
  });

  it("is guarded like every mutating UI route: session, kiosk, JSON", async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await ask()).status).toBe(401);
    vi.mocked(rejectIfKiosk).mockResolvedValueOnce(NextResponse.json({ error: "kiosk mode is read-only" }, { status: 403 }));
    expect((await ask()).status).toBe(403);
    expect((await ask({}, { "content-type": "text/plain" })).status).toBe(415);
    expect((await ask("[1]")).status).toBe(400);
    expect((await ask("{")).status).toBe(400);
    await expect(readFile(file(), "utf8")).rejects.toThrow();
  });
});

describe("GET /api/vss-request — what the AI Factory polls", () => {
  it("answers null/null with no record", async () => {
    expect(await status()).toEqual({ pending: null, last: null });
  });

  it("shows a pending request in both fields", async () => {
    const r = await created();
    expect(await status()).toEqual({
      pending: { id: r.id, requestedAt: r.requestedAt },
      last: { id: r.id, requestedAt: r.requestedAt, state: "pending", updatedAt: r.requestedAt },
    });
  });

  it("expires a request nobody acknowledged 10 minutes after requestedAt, once", async () => {
    const r = await created();
    vi.setSystemTime(new Date(T0.getTime() + 10 * 60_000 - 1));
    expect((await status()).pending).not.toBeNull();
    vi.setSystemTime(new Date(T0.getTime() + 10 * 60_000));
    const s = await status();
    expect(s.pending).toBeNull();
    expect(s.last).toEqual({ id: r.id, requestedAt: r.requestedAt, state: "expired", updatedAt: "2026-12-01T10:10:00.000Z" });
    await status();
    expect((await journalLines()).map((l) => l.state)).toEqual(["pending", "expired"]);
    // A late acknowledgement is refused, and a new press records a new request.
    expect((await ack(r.id, { state: "started" })).status).toBe(409);
    const next = await ask();
    expect(next.status).toBe(202);
    expect((await next.json()).request.id).not.toBe(r.id);
  });

  it("answers 503, never 'no request', when the record does not parse", async () => {
    await writeFile(file(), "{ not json");
    expect((await GET()).status).toBe(503);
    expect((await ask()).status).toBe(503);
  });
});

describe("POST /api/vss-request/<id>/ack — the AI Factory answers", () => {
  it("pending → started → done, with runId and message; GET follows", async () => {
    const r = await created();
    const s1 = await ack(r.id, { state: "started", runId: "run-42" });
    expect(s1.status).toBe(200);
    expect((await s1.json()).request).toMatchObject({ id: r.id, state: "started", runId: "run-42" });
    expect(await status()).toEqual({
      pending: null,
      last: { id: r.id, requestedAt: r.requestedAt, state: "started", updatedAt: T0.toISOString(), runId: "run-42" },
    });
    const s2 = await ack(r.id, { state: "done", message: "box in vss" });
    expect(s2.status).toBe(200);
    expect((await status()).last).toMatchObject({ state: "done", runId: "run-42", message: "box in vss" });
  });

  it("pending → refused and started → failed carry the message", async () => {
    const r = await created();
    expect((await (await ack(r.id, { state: "refused", message: "a switch is already running" })).json()).request.state).toBe("refused");
    expect((await status()).last).toMatchObject({ state: "refused", message: "a switch is already running" });
    const r2 = await created();
    await ack(r2.id, { state: "started" });
    expect((await (await ack(r2.id, { state: "failed", message: "vss-rtvi-vlm not ready after 15 min" })).json()).request.state).toBe("failed");
  });

  it("allows exactly pending→started|refused and started→done|failed", async () => {
    // Written out here rather than read from TRANSITIONS, so a change to the table fails this test.
    const allowed: Record<string, string[]> = { pending: ["started", "refused"], started: ["done", "failed"], refused: [], done: [], failed: [], expired: [] };
    for (const from of Object.keys(allowed)) {
      for (const to of ["started", "refused", "done", "failed"]) {
        const id = await seed(from as StoredVssRequest["state"]);
        const res = await ack(id, { state: to });
        const want = allowed[from].includes(to) ? 200 : 409;
        expect(res.status, `${from} → ${to}`).toBe(want);
        const stored = JSON.parse(await readFile(file(), "utf8")).requests[0];
        expect(stored.state, `${from} → ${to} stored`).toBe(want === 200 ? to : from);
        if (want === 409) expect((await res.json()).request.state).toBe(from);
      }
    }
  });

  it("404 for an unknown or malformed id", async () => {
    await created();
    expect((await ack("ffffffffffffffff", { state: "started" })).status).toBe(404);
    expect((await ack("../../etc", { state: "started" })).status).toBe(404);
  });

  it("400 for a bad state, runId or message (message ≤ 500 characters), 415 for a non-JSON body", async () => {
    const r = await created();
    expect((await ack(r.id, { state: "expired" })).status).toBe(400);
    expect((await ack(r.id, {})).status).toBe(400);
    expect((await ack(r.id, { state: "started", runId: 7 })).status).toBe(400);
    expect((await ack(r.id, { state: "refused", message: "x".repeat(501) })).status).toBe(400);
    expect((await ack(r.id, { state: "started" }, "text/plain")).status).toBe(415);
    expect((await status()).pending).not.toBeNull();
    expect((await ack(r.id, { state: "refused", message: "x".repeat(500) })).status).toBe(200);
  });

  it("is admitted as the config-store restore route admits the AI Factory: session, then kiosk", async () => {
    const r = await created();
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    expect((await ack(r.id, { state: "started" })).status).toBe(401);
    vi.mocked(rejectIfKiosk).mockResolvedValueOnce(NextResponse.json({ error: "kiosk mode is read-only" }, { status: 403 }));
    expect((await ack(r.id, { state: "started" })).status).toBe(403);
    expect((await status()).pending).not.toBeNull();
  });

  it("finds an older request that is no longer the newest", async () => {
    const r = await created();
    await ack(r.id, { state: "refused" });
    await created();
    expect((await ack(r.id, { state: "started" })).status).toBe(409);
  });
});

describe("the record's file lock", () => {
  it("a request waits for the lock another process holds, then writes", async () => {
    vi.useRealTimers();
    await mkdir(dir, { recursive: true });
    await writeFile(`${file()}.lock`, "999@other-pod");
    let settled = false;
    const p = ask().then((res) => {
      settled = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(settled).toBe(false);
    await rm(`${file()}.lock`);
    expect((await p).status).toBe(202);
    await expect(readFile(`${file()}.lock`, "utf8")).rejects.toThrow();
  });

  it("ten presses at once record one request", async () => {
    const codes = (await Promise.all(Array.from({ length: 10 }, () => ask()))).map((r) => r.status).sort();
    expect(codes).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 202]);
    expect(JSON.parse(await readFile(file(), "utf8")).requests).toHaveLength(1);
  });

  it("writes atomically: no temp file is left beside the record", async () => {
    await created();
    const { readdir } = await import("fs/promises");
    expect((await readdir(dir)).filter((f) => f.startsWith("vss-request"))).toEqual(["vss-request.json"]);
  });
});

describe("the visit journal", () => {
  it("records every transition as kind vss-request: who asked, then what happened", async () => {
    const r = await created();
    await ack(r.id, { state: "started", runId: "run-1" });
    await ack(r.id, { state: "done" });
    await ask({}); // the box is still llm in this test: a new request
    const lines = await journalLines();
    expect(lines[0]).toEqual({ time: T0.toISOString(), kind: "vss-request", id: r.id, state: "pending", page: "/cameras", tab: TAB, ua: "chrome/mac" });
    expect(lines.slice(1, 3)).toEqual([
      { time: T0.toISOString(), kind: "vss-request", id: r.id, state: "started", runId: "run-1" },
      { time: T0.toISOString(), kind: "vss-request", id: r.id, state: "done", runId: "run-1" },
    ]);
    expect(lines).toHaveLength(4);
  });

  it("GET /api/visits lists them and does not count them as page views", async () => {
    const r = await created();
    await ack(r.id, { state: "refused", message: "busy" });
    const s = await summarizeVisits(1, { now: T0 });
    expect(s.views).toBe(0);
    expect(s.vssRequests.map((l) => l.state).sort()).toEqual(["pending", "refused"]);
    expect(s.vssRequests.find((l) => l.state === "refused")).toMatchObject({ id: r.id, message: "busy" });
  });
});

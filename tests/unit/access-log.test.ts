// The access log: persistence from the visit journal, the 90-day / 50,000-row
// bound, the client-address rules, and GET /api/access — against a real SQLite
// file in a temp dir.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { EventEmitter } from "events";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

import { auth } from "@/lib/auth";
import { ACCESS_MAX_ROWS, closeAccessLog, listAccess, pruneAccess, recordAccess } from "@/lib/access-log";
import { openConsoleDb } from "@/lib/db-file";
import { recordVisit, recordVssRequest, resetVisitJournal } from "@/lib/visit-journal";
import {
  clientAddress,
  installPeerHeader,
  isLoopback,
  isTrusted,
  normalizeAddress,
  parseTrustedProxies,
  PEER_HEADER,
} from "@/lib/client-address";
import { GET } from "@/app/api/access/route";

const NOW = new Date("2026-12-03T15:40:00.000Z");
const DAY = 86_400_000;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "access-log-"));
  process.env.CONSOLE_DATA_DIR = dir;
  resetVisitJournal();
  closeAccessLog();
  vi.mocked(auth).mockReset().mockResolvedValue({ user: { name: "console-operator" } } as never);
});
afterEach(async () => {
  closeAccessLog();
  delete process.env.CONSOLE_DATA_DIR;
  await rm(dir, { recursive: true, force: true });
});

const all = () => listAccess({ since: new Date(0), limit: 5000 }).rows;

describe("persistence", () => {
  it("stores a view with its address, not a 'seen'", async () => {
    await recordVisit(
      { kind: "view", via: "document", page: "/incidents", ua: "chrome/windows", tab: "0123456789abcdef", address: { address: "192.0.2.7", source: "socket" } },
      { now: NOW },
    );
    await recordVisit({ kind: "seen", page: "/incidents", ua: "chrome/windows", tab: "fedcba9876543210" }, { now: NOW });
    const rows = all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      time: NOW.toISOString(),
      kind: "view",
      page: "/incidents",
      via: "document",
      ua: "chrome/windows",
      tab: "0123456789abcdef",
      address: "192.0.2.7",
      addressSource: "socket",
      requestId: null,
    });
  });

  it("stores each Start-VSS transition; outside a request the address is null, never guessed", async () => {
    await recordVssRequest(
      { id: "r1", state: "pending", page: "/incidents", tab: "0123456789abcdef", ua: "chrome/windows" },
      { now: NOW, address: { address: "198.51.100.4", source: "forwarded" } },
    );
    await recordVssRequest({ id: "r1", state: "started", runId: "2026-12-03T15:40:05.000Z" }, { now: new Date(NOW.getTime() + 5000) });
    await recordVssRequest({ id: "r1", state: "done", runId: "2026-12-03T15:40:05.000Z", message: "vss is serving" }, { now: new Date(NOW.getTime() + 9000) });
    const rows = all();
    expect(rows.map((r) => r.state)).toEqual(["done", "started", "pending"]);
    expect(rows[2]).toMatchObject({ kind: "vss-request", requestId: "r1", page: "/incidents", address: "198.51.100.4", addressSource: "forwarded" });
    expect(rows[1]).toMatchObject({ runId: "2026-12-03T15:40:05.000Z", address: null, addressSource: null });
    expect(rows[0].message).toBe("vss is serving");
  });

  it("filters: VSS requests only, and the access page's own views left out", () => {
    recordAccess({ time: NOW.toISOString(), kind: "view", page: "/access" }, NOW);
    recordAccess({ time: NOW.toISOString(), kind: "view", page: "/" }, NOW);
    recordAccess({ time: NOW.toISOString(), kind: "vss-request", page: "/access", requestId: "r1", state: "pending" }, NOW);
    const since = new Date(NOW.getTime() - DAY);
    expect(listAccess({ since }).total).toBe(3);
    // A Start-VSS request pressed on /access stays; only the page's views go.
    expect(listAccess({ since, hidePage: "/access" }).rows.map((r) => [r.kind, r.page])).toEqual([
      ["vss-request", "/access"],
      ["view", "/"],
    ]);
    expect(listAccess({ since, vssOnly: true }).rows.map((r) => r.kind)).toEqual(["vss-request"]);
  });
});

describe("pruning", () => {
  it("drops rows older than 90 days on write", () => {
    recordAccess({ time: new Date(NOW.getTime() - 91 * DAY).toISOString(), kind: "view", page: "/" }, new Date(NOW.getTime() - 91 * DAY));
    recordAccess({ time: new Date(NOW.getTime() - 89 * DAY).toISOString(), kind: "view", page: "/logs" }, new Date(NOW.getTime() - 89 * DAY));
    expect(all()).toHaveLength(2);
    recordAccess({ time: NOW.toISOString(), kind: "view", page: "/about" }, NOW);
    expect(all().map((r) => r.page)).toEqual(["/about", "/logs"]);
  });

  it("keeps exactly the newest 50,000 rows", () => {
    recordAccess({ time: NOW.toISOString(), kind: "view", page: "/" }, NOW); // creates the table
    const raw = openConsoleDb(path.join(dir, "console-data.db"));
    const ins = raw.prepare("INSERT INTO console_access (time, kind, page) VALUES (?, 'view', ?)");
    raw.transaction(() => {
      for (let i = 0; i < ACCESS_MAX_ROWS + 10; i++) ins.run(NOW.toISOString(), `/p${i}`);
    })();
    raw.close();
    recordAccess({ time: NOW.toISOString(), kind: "view", page: "/last" }, NOW);
    const d = openConsoleDb(path.join(dir, "console-data.db"));
    const { n, minPage } = d
      .prepare("SELECT COUNT(*) AS n, (SELECT page FROM console_access ORDER BY id LIMIT 1) AS minPage FROM console_access")
      .get() as { n: number; minPage: string };
    d.close();
    expect(n).toBe(ACCESS_MAX_ROWS);
    // 50,012 rows were written; the oldest 12 (the first row and /p0../p10) went.
    expect(minPage).toBe("/p11");
    expect(pruneAccess(NOW)).toBe(0);
  });
});

describe("client address", () => {
  const h = (o: Record<string, string>) => new Headers(o);
  const on = (trusted = "") => ({ peerHeaderInstalled: true, trustedProxies: trusted });

  it("is the socket peer when the peer is not a trusted proxy, whatever X-Forwarded-For says", () => {
    expect(clientAddress(h({ [PEER_HEADER]: "203.0.113.9", "x-forwarded-for": "1.2.3.4" }), on())).toEqual({ address: "203.0.113.9", source: "socket" });
    expect(clientAddress(h({ [PEER_HEADER]: "203.0.113.9", "x-forwarded-for": "1.2.3.4" }), on("10.0.0.0/8"))).toEqual({
      address: "203.0.113.9",
      source: "socket",
    });
  });

  it("behind a trusted proxy, is the nearest untrusted X-Forwarded-For hop", () => {
    expect(clientAddress(h({ [PEER_HEADER]: "::ffff:10.233.1.5", "x-forwarded-for": "198.51.100.4" }), on("10.233.0.0/16"))).toEqual({
      address: "198.51.100.4",
      source: "forwarded",
    });
    // A hop the client prepended cannot win over the one the proxy appended.
    expect(
      clientAddress(h({ [PEER_HEADER]: "10.233.1.5", "x-forwarded-for": "6.6.6.6, 198.51.100.4, 10.233.1.9" }), on("10.233.0.0/16")),
    ).toEqual({ address: "198.51.100.4", source: "forwarded" });
    // A trusted proxy that forwarded nothing: the peer itself.
    expect(clientAddress(h({ [PEER_HEADER]: "10.233.1.5" }), on("10.233.0.0/16"))).toEqual({ address: "10.233.1.5", source: "socket" });
  });

  it("is unknown when the server did not stamp the peer: a client-sent x-console-peer is ignored", () => {
    expect(clientAddress(h({ [PEER_HEADER]: "8.8.8.8" }), { peerHeaderInstalled: false })).toEqual({ address: null, source: null });
    expect(clientAddress(h({}), on())).toEqual({ address: null, source: null });
  });

  it("parses trusted proxies and matches CIDRs", () => {
    expect(parseTrustedProxies(" 10.0.0.0/8, bogus, 192.168.1.1 ,fd00::1, 1.2.3.4/40")).toEqual(["10.0.0.0/8", "192.168.1.1", "fd00::1"]);
    expect(isTrusted("10.255.0.1", ["10.0.0.0/8"])).toBe(true);
    expect(isTrusted("11.0.0.1", ["10.0.0.0/8"])).toBe(false);
    expect(isTrusted("FD00::1", ["fd00::1"])).toBe(true);
    expect(normalizeAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("::1")).toBe(true);
    expect(isLoopback("10.233.30.1")).toBe(false);
  });

  it("installPeerHeader overwrites a client-sent x-console-peer with the socket address", () => {
    class FakeServer extends EventEmitter {}
    const saved = process.env.CONSOLE_PEER_HEADER;
    try {
      installPeerHeader(FakeServer.prototype as never);
      installPeerHeader(FakeServer.prototype as never); // idempotent
      const server = new FakeServer();
      const seen: unknown[] = [];
      server.on("request", (req: { headers: Record<string, string> }) => seen.push(req.headers[PEER_HEADER]));
      server.emit("request", { headers: { [PEER_HEADER]: "8.8.8.8" }, socket: { remoteAddress: "127.0.0.1" } });
      server.emit("request", { headers: { [PEER_HEADER]: "8.8.8.8" }, socket: {} });
      expect(seen).toEqual(["127.0.0.1", undefined]);
      expect(process.env.CONSOLE_PEER_HEADER).toBe("1");
    } finally {
      if (saved === undefined) delete process.env.CONSOLE_PEER_HEADER;
      else process.env.CONSOLE_PEER_HEADER = saved;
    }
  });
});

describe("GET /api/access", () => {
  const get = (q = "") => GET(new Request(`http://console/api/access${q}`));

  beforeEach(() => {
    const now = Date.now();
    const at = (msAgo: number) => new Date(now - msAgo).toISOString();
    recordAccess({ time: at(2 * DAY), kind: "view", page: "/logs", address: "127.0.0.1", addressSource: "socket" });
    recordAccess({ time: at(60_000), kind: "view", page: "/access" });
    recordAccess({ time: at(30_000), kind: "vss-request", page: "/incidents", requestId: "r1", state: "pending", ua: "chrome/windows" });
    recordAccess({ time: at(10_000), kind: "view", page: "/" });
  });

  it("answers 401 without a session", async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    expect((await get()).status).toBe(401);
  });

  it("answers 400 on an unknown range", async () => {
    expect((await get("?range=1y")).status).toBe(400);
  });

  it("defaults to the last 24 h, newest first", async () => {
    const body = await (await get()).json();
    expect(body.range).toBe("24h");
    expect(body.rows.map((r: { page: string }) => r.page)).toEqual(["/", "/incidents", "/access"]);
    expect(body.total).toBe(3);
  });

  it("7 days includes older rows; vss=1 and hideSelf=1 filter", async () => {
    expect((await (await get("?range=7d")).json()).total).toBe(4);
    const vss = await (await get("?range=7d&vss=1")).json();
    expect(vss.rows).toHaveLength(1);
    expect(vss.rows[0]).toMatchObject({ kind: "vss-request", requestId: "r1", state: "pending", ua: "chrome/windows" });
    const noSelf = await (await get("?hideSelf=1")).json();
    expect(noSelf.rows.map((r: { page: string }) => r.page)).toEqual(["/", "/incidents"]);
  });
});

/**
 * The stored-logs reader (src/lib/helpers/loki.ts), its contract
 * (src/lib/log-store-shared.ts) and its two routes. Loki is faked with an
 * injected fetch; the routes are tested through a stubbed global fetch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";

const { mockAuth, mockKiosk, LOKI } = vi.hoisted(() => {
  const LOKI = "http://loki.example:3100";
  process.env.LOKI_URL = `${LOKI}/`; // a trailing slash is dropped
  return { mockAuth: vi.fn(), mockKiosk: { value: undefined as string | undefined }, LOKI };
});
vi.mock("@/lib/auth", () => ({ auth: mockAuth }));
// The real rejectIfKiosk runs, on this cookie.
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n === "kiosk" && mockKiosk.value ? { name: n, value: mockKiosk.value } : undefined) }),
}));

import { CLUSTER } from "@/lib/cluster-refs";
import { COLLECTED_NAMESPACES, MAX_FILTER_LEN, MAX_LINES, MAX_LINE_CHARS, isCollectedNamespace } from "@/lib/log-store-shared";
import {
  MAX_ANSWER_BYTES,
  collectedSelector,
  componentSelector,
  isLabelValue,
  logqlString,
  logStoreSummary,
  parseLokiConfig,
  recentLines,
} from "@/lib/helpers/loki";
import { GET as storeGET } from "@/app/api/logs/store/route";
import { GET as linesGET } from "@/app/api/logs/store/lines/route";

const CONFIG_YAML = `
common:
  storage:
    s3:
      endpoint: http://s3.example:80
      bucketnames: nvidia-vss-logs
      secret_access_key: '********'
limits_config:
  retention_period: 2w
`;

const NS = "1766400000000000001";
const NS_ISO = new Date(1766400000000).toISOString();

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const ok = (data: unknown) => json({ status: "success", data });

/** A fake Loki. `over` replaces the answer of a path. */
function fakeLoki(over: Record<string, (u: URL) => Response | Promise<Response>> = {}) {
  const calls: URL[] = [];
  const f = vi.fn(async (url: string) => {
    const u = new URL(url);
    calls.push(u);
    if (over[u.pathname]) return over[u.pathname](u);
    switch (u.pathname) {
      case "/ready":
        return new Response("ready");
      case "/config":
        return new Response(CONFIG_YAML);
      case "/loki/api/v1/series":
        return ok([
          { namespace: "vss-alerts", component: "vss-vios-postgres", container: "postgres" },
          { namespace: "vss-alerts", component: "vss-vios-postgres", container: "init" },
          { namespace: "console", component: "console", container: "console" },
          { namespace: "other-app", component: "x", container: "x" },
          { namespace: "console", component: 'x"} or {a="b', container: "x" },
        ]);
      case "/loki/api/v1/query":
        return ok({ result: [{ metric: { namespace: "console", component: "console" }, value: [0, "3"] }] });
      case "/loki/api/v1/query_range":
        return ok({
          result: [
            { stream: { pod: "p-0", container: "c" }, values: [[NS, "newest"], ["1766399000000000000", "older"]] },
            { stream: { pod: "p-1" }, values: [["1766399500000000000", "middle"]] },
          ],
        });
      default:
        return new Response("not found", { status: 404 });
    }
  });
  return { f, calls };
}
const refused = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

describe("the collected namespaces", () => {
  it("admits every namespace of the list and any vss-<profile>", () => {
    for (const ns of [...COLLECTED_NAMESPACES.names, "vss-base", "vss-alerts"]) expect(isCollectedNamespace(ns), ns).toBe(true);
  });
  it("refuses any other, and anything that only looks like one", () => {
    for (const ns of ["", "default", "kube-system", "vss", "vss-", "xvss-a", "console ", "Console", "console\n", 'vss-a"}', "vss-a|.+", "vss-.+", `vss-${"a".repeat(60)}`])
      expect(isCollectedNamespace(ns), JSON.stringify(ns)).toBe(false);
  });
  it("is the selector of every query that spans components", () => {
    expect(collectedSelector()).toBe(
      '{namespace=~"vss-.+|vst|rtvi|agent|alerts|demo-data|pyramid-ingress|console|observability"}',
    );
  });
});

describe("LogQL text", () => {
  it("keeps any text inside one string literal", () => {
    expect(logqlString('a"b')).toBe('"a\\"b"');
    expect(logqlString("a\\b")).toBe('"a\\\\b"');
    expect(logqlString('\\"} |= "')).toBe('"\\\\\\"} |= \\""');
    expect(logqlString("a\nb\r\tc")).toBe('"a\\nb\\r\\tc"');
    expect(logqlString("{x=`y`}")).toBe('"{x=`y`}"');
    expect(logqlString("a\u0000b")).toBe('"a\\u0000b"');
    expect(logqlString("é 🎥 \ud800")).toBe('"é 🎥 �"');
  });
  it("refuses a component that is not a label value, and a namespace outside the list", () => {
    for (const bad of ['a"}', "a,b", "a b", "", "-a", "a\n", 'x"} or {y="z', "a".repeat(64)]) {
      expect(isLabelValue(bad), JSON.stringify(bad)).toBe(false);
      expect(() => componentSelector("console", bad)).toThrow();
    }
    expect(() => componentSelector("default", "c")).toThrow();
    expect(componentSelector("console", "console")).toBe('{namespace="console",component="console"}');
  });
});

describe("parseLokiConfig", () => {
  it("reads bucket, endpoint and retention", () => {
    expect(parseLokiConfig(CONFIG_YAML)).toEqual({ bucket: "nvidia-vss-logs", endpoint: "http://s3.example:80", retention: "2w" });
  });
  it("drops credentials written into the endpoint", () => {
    const at = (endpoint: string) => parseLokiConfig(`common: {storage: {s3: {endpoint: "${endpoint}"}}}`).endpoint;
    expect(at("http://AKIDEXAMPLE:s3cr@et@s3.example:80")).toBe("http://s3.example:80");
    expect(at("key:secret@s3.example")).toBe("s3.example");
  });
  it("answers nulls on text that is not the config", () => {
    expect(parseLokiConfig(": : :")).toEqual({ bucket: null, endpoint: null, retention: null });
  });
});

describe("logStoreSummary", () => {
  it("lists every component of the last 7 days, stopped ones included, and only collected namespaces", async () => {
    const { f, calls } = fakeLoki();
    const s = await logStoreSummary(f);
    expect(s).toMatchObject({ state: "ok", problem: null, warning: null, bucket: "nvidia-vss-logs", retention: "2w" });
    expect(s.components).toEqual([
      { namespace: "console", component: "console", linesLastHour: 3, lastLineAt: NS_ISO },
      { namespace: "vss-alerts", component: "vss-vios-postgres", linesLastHour: 0, lastLineAt: NS_ISO },
    ]);
    const series = calls.find((c) => c.pathname.endsWith("/series"))!.searchParams;
    expect(series.get("match[]")).toBe(collectedSelector());
    const range = BigInt(series.get("end")!) - BigInt(series.get("start")!);
    expect(range).toBe(BigInt(7 * 24 * 3600) * BigInt(1_000_000_000));
    // Nothing Loki returned outside the allow-list becomes a query.
    expect(calls.some((c) => /other-app|or \{/.test(c.searchParams.get("query") ?? ""))).toBe(false);
    expect(calls.every((c) => c.origin === LOKI)).toBe(true);
  });

  it("an empty Loki is ok with no component", async () => {
    const { f } = fakeLoki({ "/loki/api/v1/series": () => ok([]) });
    expect(await logStoreSummary(f)).toMatchObject({ state: "ok", problem: null, warning: null, components: [] });
  });

  it("Loki down: unreachable, with the address and the reason", async () => {
    const s = await logStoreSummary(vi.fn(async () => { throw refused(); }));
    expect(s).toMatchObject({ state: "unreachable", problem: `Loki does not answer at ${LOKI} (connection refused)`, components: [] });
  });
  it("Loki silent: unreachable, no answer in time", async () => {
    const s = await logStoreSummary(vi.fn(async () => { throw new DOMException("x", "TimeoutError"); }));
    expect(s.problem).toContain("no answer in time");
  });
  it("Loki starting: unreachable, with the status", async () => {
    const { f } = fakeLoki({ "/ready": () => new Response("Ingester not ready", { status: 503 }) });
    expect(await logStoreSummary(f)).toMatchObject({ state: "unreachable", problem: expect.stringContaining("HTTP 503") });
  });
  it("the list refused or unreadable: error, never an empty ok", async () => {
    for (const r of [() => new Response("boom", { status: 500 }), () => new Response("<html>"), () => json({ hello: 1 })]) {
      const s = await logStoreSummary(fakeLoki({ "/loki/api/v1/series": r }).f);
      expect(s.state).toBe("error");
      expect(s.problem).toBeTruthy();
    }
  });
  it("a figure Loki did not give is null with a warning, not 0", async () => {
    const down = () => new Response("x", { status: 500 });
    const s = await logStoreSummary(fakeLoki({ "/loki/api/v1/query": down, "/loki/api/v1/query_range": down }).f);
    expect(s.state).toBe("ok");
    expect(s.components[0]).toMatchObject({ linesLastHour: null, lastLineAt: null });
    expect(s.warning).toMatch(/lines per hour .*HTTP 500.* and the last line/);
  });
  it("every request is bounded in time", async () => {
    const { f } = fakeLoki();
    await logStoreSummary(f);
    for (const [, init] of f.mock.calls as unknown as Array<[string, RequestInit]>) expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("LOKI_URL", () => {
  const loki = CLUSTER.loki as { url: string | null };
  const configured = loki.url;
  afterEach(() => { loki.url = configured; });

  it("unset or blank: there is no default address, no request, and the reason is said", async () => {
    for (const v of [undefined, "", "  "]) {
      vi.stubEnv("LOKI_URL", v);
      vi.resetModules();
      const fresh = await import("@/lib/helpers/loki");
      const f = vi.fn();
      expect(await fresh.logStoreSummary(f)).toMatchObject({ state: "not-configured", problem: "LOKI_URL is not set on this console" });
      expect(await fresh.recentLines("console", "console", {}, f)).toEqual({ problem: "LOKI_URL is not set on this console" });
      expect(f).not.toHaveBeenCalled();
    }
    vi.unstubAllEnvs();
  });
  it("with credentials or malformed: refused without printing it", async () => {
    for (const bad of ["http://op:hunter2@loki:3100", "loki:3100", "not a url hunter2"]) {
      loki.url = bad;
      const f = vi.fn();
      const s = await logStoreSummary(f);
      expect(s.state).toBe("not-configured");
      expect(JSON.stringify(s)).not.toContain("hunter2");
      expect(f).not.toHaveBeenCalled();
    }
  });
});

describe("recentLines", () => {
  it("merges the streams oldest first, and passes the bounds and the escaped filter", async () => {
    const { f, calls } = fakeLoki();
    const r = await recentLines("vss-alerts", "vss-vios-postgres", { limit: 99999, since: "6h", filter: 'ERR"} |= "' }, f);
    if ("problem" in r) throw new Error(r.problem);
    expect(r.lines.map((l) => [l.line, l.pod])).toEqual([["older", "p-0"], ["middle", "p-1"], ["newest", "p-0"]]);
    expect(r.lines[2].ts).toBe(NS_ISO);
    expect(r.truncated).toBe(false);
    const p = calls[0].searchParams;
    expect(p.get("limit")).toBe(String(MAX_LINES));
    expect(p.get("since")).toBe("6h");
    expect(p.get("query")).toBe('{namespace="vss-alerts",component="vss-vios-postgres"} |= "ERR\\"} |= \\""');
  });
  it("says when the limit was reached, and cuts a very long line", async () => {
    const long = "x".repeat(MAX_LINE_CHARS + 5);
    const { f } = fakeLoki({ "/loki/api/v1/query_range": () => ok({ result: [{ stream: {}, values: [[NS, long]] }] }) });
    const r = await recentLines("console", "console", { limit: 1 }, f);
    if ("problem" in r) throw new Error(r.problem);
    expect(r.truncated).toBe(true);
    expect(r.lines[0].line).toHaveLength(MAX_LINE_CHARS + `… [cut, ${long.length} characters]`.length);
  });
  it("an empty answer is no line; a failed one is a problem", async () => {
    const none = fakeLoki({ "/loki/api/v1/query_range": () => ok({ result: [] }) });
    expect(await recentLines("console", "console", {}, none.f)).toEqual({ lines: [], truncated: false });
    expect(await recentLines("console", "console", {}, vi.fn(async () => { throw refused(); }))).toEqual({
      problem: "Loki did not answer: connection refused",
    });
    expect(await recentLines("console", "console", {}, vi.fn(async () => new Response("secret body", { status: 500 })))).toEqual({
      problem: "Loki returned HTTP 500",
    });
  });
});

describe("a Loki that starts answering, then stalls", () => {
  const loki = CLUSTER.loki as { url: string | null };
  const configured = loki.url;
  // A real server and the real fetch: what is tested is that the time limit
  // still holds while the body is read, after the headers arrived.
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"status":"success","data":');
  });
  beforeEach(async () => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    loki.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms / 5)); // 5 s would be a slow test
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    loki.url = configured;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  it("the lines are given up on, with no answer in time as the reason", async () => {
    let started = 0;
    const f = async (url: string, init?: RequestInit) => {
      const res = await fetch(url, init);
      started = res.status;
      return res;
    };
    const waited = new Promise((done) => setTimeout(done, 3_000, "still waiting after 3 s"));
    expect(await Promise.race([recentLines("console", "console", {}, f), waited])).toEqual({
      problem: "Loki did not answer: no answer in time",
    });
    expect(started).toBe(200);
  });
});

describe("the size of an answer", () => {
  const CHUNK = 1_000_000;
  const TOO_LARGE = "Loki's answer is larger than 16 MB, the most the console reads";
  /** An answer that never ends by itself; counts what the reader pulled. */
  function endless() {
    const seen = { bytes: 0, cancelled: false };
    const chunk = new Uint8Array(CHUNK).fill(0x20);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          // A reader without a cap fails here instead of filling the memory.
          if (seen.bytes >= 3 * MAX_ANSWER_BYTES) return c.close();
          seen.bytes += CHUNK;
          c.enqueue(chunk);
        },
        cancel() { seen.cancelled = true; },
      },
      { highWaterMark: 0 },
    );
    return { res: new Response(body), seen };
  }

  it("lines: reading stops at the cap, the connection is dropped, and the reason says what to do", async () => {
    const { res, seen } = endless();
    const r = await recentLines("console", "console", {}, vi.fn(async () => res));
    expect(r).toEqual({ problem: `${TOO_LARGE}; a shorter range or a text filter may make it smaller` });
    expect(seen).toEqual({ bytes: MAX_ANSWER_BYTES + CHUNK, cancelled: true });
  });

  it("an answer of exactly the cap is read, one byte more is not", async () => {
    const answer = JSON.stringify({ status: "success", data: { result: [{ stream: {}, values: [[NS, "é🎥"]] }] } });
    const pad = MAX_ANSWER_BYTES - Buffer.byteLength(answer);
    const at = (extra: number) =>
      recentLines("console", "console", {}, vi.fn(async () => new Response(answer + " ".repeat(pad + extra))));
    expect(await at(0)).toMatchObject({ lines: [{ line: "é🎥" }] });
    expect(await at(1)).toMatchObject({ problem: expect.stringContaining("larger than 16 MB") });
  });

  it("a character split between two chunks is kept whole", async () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ status: "success", data: { result: [{ stream: {}, values: [[NS, "é🎥"]] }] } }),
    );
    const body = new ReadableStream<Uint8Array>({
      start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); },
    });
    expect(await recentLines("console", "console", {}, vi.fn(async () => new Response(body)))).toMatchObject({ lines: [{ line: "é🎥" }] });
  });

  it("the summary: each of its four reads is capped and says so", async () => {
    const over = async (path: string) => {
      const seen: Array<ReturnType<typeof endless>["seen"]> = [];
      const s = await logStoreSummary(
        fakeLoki({ [path]: () => { const e = endless(); seen.push(e.seen); return e.res; } }).f,
      );
      expect(seen.length, path).toBeGreaterThan(0);
      for (const x of seen) expect(x, path).toEqual({ bytes: MAX_ANSWER_BYTES + CHUNK, cancelled: true });
      return s;
    };
    expect(await over("/loki/api/v1/series")).toMatchObject({ state: "error", problem: TOO_LARGE });
    expect(await over("/config")).toMatchObject({
      state: "ok", bucket: null, retention: null, warning: `Could not read where the logs are kept (${TOO_LARGE}).`,
    });
    expect(await over("/loki/api/v1/query")).toMatchObject({ state: "ok", warning: `Could not read lines per hour (${TOO_LARGE}).` });
    expect(await over("/loki/api/v1/query_range")).toMatchObject({ state: "ok", warning: "Could not read the last line of some components." });
  });
});

describe("routes", () => {
  let loki: ReturnType<typeof fakeLoki>;
  beforeEach(() => {
    mockAuth.mockResolvedValue({ user: { name: "op" } });
    loki = fakeLoki();
    vi.stubGlobal("fetch", loki.f);
  });
  afterEach(() => {
    mockKiosk.value = undefined;
    vi.unstubAllGlobals();
  });

  const store = (q: Record<string, string> = {}) =>
    storeGET(new NextRequest(`http://x/api/logs/store?${new URLSearchParams(q)}`));
  const lines = (q: Record<string, string> = {}) =>
    linesGET(
      new NextRequest(
        `http://x/api/logs/store/lines?${new URLSearchParams({ namespace: "vss-alerts", component: "vss-vios-postgres", ...q })}`,
      ),
    );

  it("401 without a session, and Loki is not called", async () => {
    mockAuth.mockResolvedValue(null);
    expect((await store()).status).toBe(401);
    expect((await lines()).status).toBe(401);
    expect(loki.f).not.toHaveBeenCalled();
  });
  it("store: 403 in kiosk mode, and Loki is not called", async () => {
    mockKiosk.value = "1";
    const res = await store();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain("kiosk mode, which hides the logs");
    expect(loki.f).not.toHaveBeenCalled();
  });
  it("lines: 403 in kiosk mode, and Loki is not called", async () => {
    mockKiosk.value = "1";
    const res = await lines();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain("kiosk mode, which hides the logs");
    expect(loki.f).not.toHaveBeenCalled();
  });
  it("both routes refuse a namespace that is not collected, before calling Loki", async () => {
    for (const namespace of ["kube-system", "default", 'vss-a"}', "vss-.*", ""]) {
      for (const res of [await store({ namespace }), await lines({ namespace })]) {
        expect(res.status, namespace).toBe(400);
        expect((await res.json()).error).toBe("namespace is not one whose logs are stored");
      }
    }
    expect(loki.f).not.toHaveBeenCalled();
  });
  it("lines refuses every value out of bounds, naming it", async () => {
    for (const [q, named] of [
      [{ component: 'a"}' }, "component"],
      [{ component: "" }, "component"],
      [{ since: "30d" }, "since"],
      [{ since: "1h&x=1" }, "since"],
      [{ limit: "0" }, "limit"],
      [{ limit: String(MAX_LINES + 1) }, "limit"],
      [{ limit: "1e9" }, "limit"],
      [{ limit: "-5" }, "limit"],
      [{ filter: "x".repeat(MAX_FILTER_LEN + 1) }, "filter"],
    ] as Array<[Record<string, string>, string]>) {
      const res = await lines(q);
      expect(res.status, JSON.stringify(q)).toBe(400);
      expect((await res.json()).error).toContain(named);
    }
    expect(loki.f).not.toHaveBeenCalled();
  });
  it("the store route returns the summary, narrowed to one namespace on request", async () => {
    expect((await (await store()).json()).components).toHaveLength(2);
    const one = await (await store({ namespace: "console" })).json();
    expect(one.components.map((c: { namespace: string }) => c.namespace)).toEqual(["console"]);
  });
  it("the lines route returns lines, and 502 with the reason when Loki is down", async () => {
    const good = await lines({ since: "24h", limit: "10", filter: "a" });
    expect(good.status).toBe(200);
    expect((await good.json()).lines).toHaveLength(3);
    vi.stubGlobal("fetch", vi.fn(async () => { throw refused(); }));
    const bad = await lines();
    expect(bad.status).toBe(502);
    expect(await bad.json()).toEqual({ error: "Loki did not answer: connection refused" });
    // The store route answers 200: "cannot be read" is its answer.
    expect((await (await store()).json()).state).toBe("unreachable");
  });
});

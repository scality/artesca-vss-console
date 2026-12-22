import "server-only";
import { parse as parseYaml } from "yaml";
import { CLUSTER } from "../cluster-refs";
import { createLogger } from "@/lib/logger";
import {
  COLLECTED_NAMESPACES,
  DEFAULT_LINES,
  LISTED_OVER,
  MAX_LINES,
  MAX_LINE_CHARS,
  isCollectedNamespace,
  type LogStoreComponent,
  type LogStoreSummary,
  type Since,
  type StoredLine,
  type StoredLines,
} from "@/lib/log-store-shared";

const log = createLogger("loki");

// The stack's stored logs: a log collector on every node ships the container
// logs of COLLECTED_NAMESPACES to Loki, which keeps them in an S3 bucket of the
// stack's object store. The console only reads Loki's HTTP API (no S3
// credential, no RBAC): Loki labels every line with `namespace`, `component`
// (the pod's app.kubernetes.io/name, else app, else the container) and
// `container`, and lines are masked before they leave the node. Nothing here
// logs a line, a filter or a Loki answer: the console's own output is collected
// too.

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const QUERY_TIMEOUT_MS = 5_000;
const READY_TIMEOUT_MS = 3_000;
/** For all the "last line" lookups together; what is not answered by then reads unknown. */
const LAST_LINE_BUDGET_MS = 8_000;
const LAST_LINE_CONCURRENCY = 6;
/** The most of one answer that is read: 1,000 lines at Loki's 256 KB line maximum would be 256 MB. */
export const MAX_ANSWER_BYTES = 16_000_000;
const TOO_LARGE = `Loki's answer is larger than ${MAX_ANSWER_BYTES / 1_000_000} MB, the most the console reads`;

const LISTED_OVER_MS = 7 * 24 * 3600 * 1000;

// Kubernetes label values: what a component may be.
const LABEL_VALUE_RE = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

export function isLabelValue(v: string): boolean {
  return LABEL_VALUE_RE.test(v);
}

/**
 * A LogQL string literal for any text: quotes, backslashes and control
 * characters escaped, so it stays one literal whatever it holds. LogQL reads
 * double-quoted strings as Go does, and every escape JSON emits is a Go one,
 * except a lone surrogate — replaced first.
 */
export function logqlString(s: string): string {
  return JSON.stringify(s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�"));
}

export function componentSelector(namespace: string, component: string): string {
  if (!isCollectedNamespace(namespace)) throw new Error("namespace is not one the log collector ships");
  if (!isLabelValue(component)) throw new Error("component must be a Kubernetes label value");
  return `{namespace=${logqlString(namespace)},component=${logqlString(component)}}`;
}

/** Every collected namespace. The names hold only [a-z0-9-], so none needs regex escaping; Loki anchors the match. */
export function collectedSelector(): string {
  const { prefix, names } = COLLECTED_NAMESPACES;
  return `{namespace=~${logqlString([`${prefix}.+`, ...names].join("|"))}}`;
}

/** Loki's base URL, or why there is none to call. */
function lokiBase(): { url: string } | { problem: string } {
  const url = CLUSTER.loki.url;
  if (!url) return { problem: "LOKI_URL is not set on this console" };
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
    // fetch refuses such a URL, and its error would print the password.
    if (u.username || u.password) return { problem: "LOKI_URL must not carry a user name or a password" };
    return { url };
  } catch {
    return { problem: "LOKI_URL is not a valid http(s) URL" };
  }
}

/** Why a fetch failed, without its raw message. */
function failure(err: unknown): string {
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) return "no answer in time";
  const code = ((err as { cause?: { code?: unknown } })?.cause?.code ?? (err as { code?: unknown })?.code) as unknown;
  if (code === "ECONNREFUSED") return "connection refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "its host name does not resolve";
  return typeof code === "string" ? code : "connection failed";
}

type Answer<T> = { ok: true; body: T } | { ok: false; reason: string };

/**
 * A response's text, or null once it passes MAX_ANSWER_BYTES: the rest is not
 * read and the connection is dropped. Counts the bytes received, after
 * decompression, so neither a missing nor a compressed content-length matters.
 */
async function readBounded(resp: Response): Promise<string | null> {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > MAX_ANSWER_BYTES) {
      reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** The only place a Loki body is read. */
async function getText(
  fetchImpl: FetchLike,
  url: string,
  signal: AbortSignal = AbortSignal.timeout(QUERY_TIMEOUT_MS),
): Promise<Answer<string>> {
  try {
    const resp = await fetchImpl(url, { signal, cache: "no-store" });
    if (!resp.ok) return { ok: false, reason: `Loki returned HTTP ${resp.status}` };
    const body = await readBounded(resp);
    return body === null ? { ok: false, reason: TOO_LARGE } : { ok: true, body };
  } catch (err) {
    return { ok: false, reason: `Loki did not answer: ${failure(err)}` };
  }
}

async function getJson(fetchImpl: FetchLike, url: string, signal?: AbortSignal): Promise<Answer<unknown>> {
  const res = await getText(fetchImpl, url, signal);
  if (!res.ok) return res;
  try {
    const body = JSON.parse(res.body) as { status?: unknown } | null;
    if (body && body.status === "success") return { ok: true, body };
  } catch {
    // reported below
  }
  return { ok: false, reason: "Loki's answer is not the expected JSON" };
}

const NONE = { bucket: null, endpoint: null, retention: null };

/** bucket, endpoint and retention out of Loki's /config (YAML; secrets print as ********). */
export function parseLokiConfig(text: string): Pick<LogStoreSummary, "bucket" | "endpoint" | "retention"> {
  try {
    const cfg = parseYaml(text) as Record<string, unknown>;
    const s3 = ((cfg?.common as Record<string, unknown>)?.storage as Record<string, unknown>)?.s3 as
      | Record<string, unknown>
      | undefined;
    const limits = cfg?.limits_config as Record<string, unknown> | undefined;
    const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
    // An endpoint may be written with its credentials in it: keep what follows them.
    const endpoint = str(s3?.endpoint)?.replace(/^([a-z][a-z0-9+.-]*:\/\/)?.*@/i, "$1") ?? null;
    return { bucket: str(s3?.bucketnames), endpoint, retention: str(limits?.retention_period) };
  } catch {
    return NONE;
  }
}

interface LokiSeries {
  data?: Array<Record<string, string>>;
}
interface LokiVector {
  data?: { result?: Array<{ metric?: Record<string, string>; value?: [number, string] }> };
}
interface LokiStreams {
  data?: { result?: Array<{ stream?: Record<string, string>; values?: Array<[string, string]> }> };
}

function nsToIso(ns: string): string {
  return new Date(Number(BigInt(ns) / BigInt(1_000_000))).toISOString();
}

function byTime(a: string, b: string): number {
  const d = BigInt(a) - BigInt(b);
  return d < BigInt(0) ? -1 : d > BigInt(0) ? 1 : 0;
}

/**
 * What a console user needs to know about the stored logs: whether they can be
 * read at all, where they are kept and for how long, and, for every component
 * with a line in the last 7 days — running or not — how many lines arrived in
 * the last hour and when the last one did.
 */
export async function logStoreSummary(fetchImpl: FetchLike = fetch): Promise<LogStoreSummary> {
  const empty = { ...NONE, components: [], warning: null };
  const base = lokiBase();
  if ("problem" in base) return { ...empty, state: "not-configured", problem: base.problem };
  const { url } = base;

  try {
    const ready = await fetchImpl(`${url}/ready`, { signal: AbortSignal.timeout(READY_TIMEOUT_MS), cache: "no-store" });
    if (!ready.ok) {
      return { ...empty, state: "unreachable", problem: `Loki is not ready at ${url} (HTTP ${ready.status})` };
    }
  } catch (err) {
    const why = failure(err);
    log.info("not reachable", { reason: why });
    return { ...empty, state: "unreachable", problem: `Loki does not answer at ${url} (${why})` };
  }

  const now = Date.now();
  const series = new URLSearchParams({
    "match[]": collectedSelector(),
    start: `${now - LISTED_OVER_MS}000000`,
    end: `${now}000000`,
  });
  const hour = new URLSearchParams({
    query: `sum by (namespace, component) (count_over_time(${collectedSelector()}[1h]))`,
  });
  const [config, listed, counts] = await Promise.all([
    getText(fetchImpl, `${url}/config`),
    getJson(fetchImpl, `${url}/loki/api/v1/series?${series}`),
    getJson(fetchImpl, `${url}/loki/api/v1/query?${hour}`),
  ]);
  // Unread, where and how long show as "unknown"; the list is still useful.
  const where = config.ok ? parseLokiConfig(config.body) : NONE;
  if (!listed.ok) return { ...empty, ...where, state: "error", problem: listed.reason };

  const perHour = new Map<string, number>();
  if (counts.ok) {
    for (const r of (counts.body as LokiVector).data?.result ?? []) {
      perHour.set(`${r.metric?.namespace}/${r.metric?.component}`, Math.round(Number(r.value?.[1] ?? 0)));
    }
  }

  const found = new Map<string, LogStoreComponent>();
  for (const s of (listed.body as LokiSeries).data ?? []) {
    const { namespace = "", component = "" } = s;
    if (!isCollectedNamespace(namespace) || !isLabelValue(component)) continue;
    const key = `${namespace}/${component}`;
    found.set(key, { namespace, component, linesLastHour: counts.ok ? (perHour.get(key) ?? 0) : null, lastLineAt: null });
  }
  const components = [...found.values()].sort(
    (a, b) => a.namespace.localeCompare(b.namespace) || a.component.localeCompare(b.component),
  );

  // The time of the last line: one backward query of limit 1 per component.
  const budget = AbortSignal.timeout(LAST_LINE_BUDGET_MS);
  const queue = [...components];
  await Promise.all(
    Array.from({ length: LAST_LINE_CONCURRENCY }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        if (budget.aborted) return;
        const q = new URLSearchParams({
          query: componentSelector(c.namespace, c.component),
          limit: "1",
          direction: "backward",
          since: LISTED_OVER,
        });
        const last = await getJson(fetchImpl, `${url}/loki/api/v1/query_range?${q}`, budget);
        if (!last.ok) continue;
        const times = ((last.body as LokiStreams).data?.result ?? []).flatMap((s) => (s.values ?? []).map((v) => v[0]));
        const newest = times.sort(byTime).at(-1);
        if (newest) c.lastLineAt = nsToIso(newest);
      }
    }),
  );

  const missing: string[] = [];
  if (!config.ok) missing.push(`where the logs are kept (${config.reason})`);
  if (!counts.ok) missing.push(`lines per hour (${counts.reason})`);
  if (components.some((c) => c.lastLineAt === null)) missing.push("the last line of some components");
  return {
    state: "ok",
    problem: null,
    ...where,
    components,
    warning: missing.length > 0 ? `Could not read ${missing.join(" and ")}.` : null,
  };
}

/**
 * The most recent lines of one component, oldest first — also for a pod that no
 * longer runs (scaled to 0, restarted), unlike the live tail. An unanswered
 * query is a `problem`, never an empty list.
 */
export async function recentLines(
  namespace: string,
  component: string,
  opts: { limit?: number; since?: Since; filter?: string } = {},
  fetchImpl: FetchLike = fetch,
): Promise<StoredLines | { problem: string }> {
  const selector = componentSelector(namespace, component);
  const base = lokiBase();
  if ("problem" in base) return base;

  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_LINES)), MAX_LINES);
  const q = new URLSearchParams({
    query: opts.filter ? `${selector} |= ${logqlString(opts.filter)}` : selector,
    limit: String(limit),
    direction: "backward",
    since: opts.since ?? "1h",
  });
  const res = await getJson(fetchImpl, `${base.url}/loki/api/v1/query_range?${q}`);
  if (!res.ok) {
    const hint = res.reason === TOO_LARGE ? "; a shorter range or a text filter may make it smaller" : "";
    return { problem: res.reason + hint };
  }

  const rows: Array<{ ns: string; line: StoredLine }> = [];
  for (const s of (res.body as LokiStreams).data?.result ?? []) {
    for (const [ns, text] of s.values ?? []) {
      const line =
        text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}… [cut, ${text.length} characters]` : text;
      rows.push({ ns, line: { ts: nsToIso(ns), pod: s.stream?.pod ?? null, container: s.stream?.container ?? null, line } });
    }
  }
  rows.sort((a, b) => byTime(a.ns, b.ns));
  return { lines: rows.slice(-limit).map((r) => r.line), truncated: rows.length >= limit };
}

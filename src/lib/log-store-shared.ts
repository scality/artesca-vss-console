// The stored logs' contract — shared by the Loki reader (src/lib/helpers/loki.ts),
// its two routes and the "Stored logs" tab. No server imports: the tab is a
// client component.

/**
 * The namespaces the log collector ships to Loki: the VSS release
 * (`vss-<profile>`), the namespaces of the raw-manifest layout, the ingress
 * front, this console, and the log pipeline itself. The single allow-list of
 * GET /api/logs/store and GET /api/logs/store/lines: Loki has no authentication
 * of its own, so another workload's lines in the same Loki stay out of reach here.
 */
export const COLLECTED_NAMESPACES = {
  prefix: "vss-",
  names: ["vst", "rtvi", "agent", "alerts", "demo-data", "pyramid-ingress", "console", "observability"],
} as const;

const DNS_LABEL_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

export function isCollectedNamespace(ns: string): boolean {
  if (!DNS_LABEL_RE.test(ns)) return false;
  return ns.startsWith(COLLECTED_NAMESPACES.prefix) || (COLLECTED_NAMESPACES.names as readonly string[]).includes(ns);
}

/** The time ranges a reader may ask for; the longest is also how far back a component is listed. */
export const SINCE_CHOICES = ["1h", "6h", "24h", "7d"] as const;
export type Since = (typeof SINCE_CHOICES)[number];
export const LISTED_OVER: Since = "7d";

export function isSince(v: string): v is Since {
  return (SINCE_CHOICES as readonly string[]).includes(v);
}

export const DEFAULT_LINES = 500;
export const MAX_LINES = 1000;
export const MAX_FILTER_LEN = 200;
/** A longer line is cut, and says so. */
export const MAX_LINE_CHARS = 8000;

export interface LogStoreComponent {
  namespace: string;
  component: string;
  /** Lines received in the last hour; null when Loki did not say. */
  linesLastHour: number | null;
  /** ISO time of the last line of the last 7 days; null when Loki did not say. */
  lastLineAt: string | null;
}

/** `ok`: the list below is what Loki holds. Anything else: nothing was read,
 *  `problem` says why, and the empty list means nothing. */
export type LogStoreState = "ok" | "not-configured" | "unreachable" | "error";

export interface LogStoreSummary {
  state: LogStoreState;
  problem: string | null;
  /** Where the logs are kept and for how long, as Loki reports it (/config). */
  bucket: string | null;
  endpoint: string | null;
  retention: string | null;
  /** Every component with a line in the last 7 days, running or not. */
  components: LogStoreComponent[];
  /** Part of the figures could not be read (they are null). */
  warning: string | null;
}

export interface StoredLine {
  /** ISO time the line was written. */
  ts: string;
  pod: string | null;
  container: string | null;
  line: string;
}

export interface StoredLines {
  /** Oldest first. */
  lines: StoredLine[];
  /** The limit was reached: older lines exist in the range. */
  truncated: boolean;
}

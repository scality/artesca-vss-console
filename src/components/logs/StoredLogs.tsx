"use client";

// The "Stored logs" tab of /logs: the stack's container logs as kept in S3
// (Loki), including those of pods that no longer run. Reads /api/logs/store
// and /api/logs/store/lines; lines are masked before they leave the node.
// "No stored lines" is said only when Loki answered with none: a Loki that is
// absent or does not answer shows the reason instead.
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import {
  DEFAULT_LINES,
  MAX_FILTER_LEN,
  SINCE_CHOICES,
  type LogStoreSummary,
  type Since,
  type StoredLines,
} from "@/lib/log-store-shared";

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: "no-store" });
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  // Kiosk mode hides /logs; a tab opened before the browser entered it lands here.
  if (res.status === 403) throw new Error("this browser is in kiosk mode, which hides the logs; leave kiosk mode to read them");
  if (!res.ok) throw new Error(body?.error ?? `the console answered HTTP ${res.status}`);
  if (!body) throw new Error("the console's answer is not the expected one; reload the page and sign in again");
  return body;
}

function Problem({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div
      role="alert"
      data-testid="stored-logs-problem"
      className="rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 space-y-1"
    >
      <p className="font-semibold">{title}</p>
      <p className="break-words">{children}</p>
    </div>
  );
}

const PROBLEM_TITLE = {
  "not-configured": "Stored logs are not configured.",
  unreachable: "Stored logs cannot be read.",
  error: "Stored logs cannot be read.",
} as const;

const PROBLEM_HINT = {
  "not-configured": "Set it in the console-env ConfigMap once log shipping is installed.",
  unreachable: "Log shipping is not installed on this cluster, or Loki is down or still starting.",
  error: "",
} as const;

function RefreshButton({ onClick, busy, label }: { onClick: () => void; busy: boolean; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-sm hover:bg-muted disabled:opacity-50"
    >
      <RefreshCw className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} aria-hidden />
      {label}
    </button>
  );
}

export function StoredLogs() {
  const [pick, setPick] = React.useState<{ namespace: string; component: string; opensOn: Since } | null>(null);
  const summary = useQuery({
    queryKey: ["stored-logs"],
    queryFn: () => getJson<LogStoreSummary>("/api/logs/store"),
    staleTime: 30_000,
    retry: false,
  });

  const refresh = <RefreshButton onClick={() => void summary.refetch()} busy={summary.isFetching} label="Refresh" />;
  if (summary.error) {
    return (
      <div className="space-y-3">
        <Problem title="Stored logs cannot be read.">{summary.error.message}.</Problem>
        {refresh}
      </div>
    );
  }
  const s = summary.data;
  if (!s) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (s.state !== "ok") {
    return (
      <div className="space-y-3">
        <Problem title={PROBLEM_TITLE[s.state]}>
          {s.problem}. {PROBLEM_HINT[s.state]}
        </Problem>
        {refresh}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="text-sm text-muted-foreground break-words min-w-0">
          Kept in bucket <span className="font-mono">{s.bucket ?? "unknown"}</span>
          {s.endpoint ? <> at <span className="font-mono break-all">{s.endpoint}</span></> : null}, retention{" "}
          <span className="font-mono">{s.retention ?? "unknown"}</span>. Known secret formats are masked before a line is stored.
        </p>
        {refresh}
      </div>
      {s.warning && <p role="status" className="text-sm text-amber-700">{s.warning}</p>}
      {s.components.length === 0 ? (
        <p data-testid="stored-logs-empty" className="text-sm text-muted-foreground">
          Loki answers, and holds no line of the last 7 days.
        </p>
      ) : (
        <div className="max-h-80 overflow-auto rounded-md border border-border">
          <table className="w-full text-sm">
            <caption className="sr-only">Components with a stored line in the last 7 days</caption>
            <thead className="sticky top-0 bg-muted text-left text-muted-foreground">
              <tr>
                <th className="px-3 py-1.5 font-medium">Namespace</th>
                <th className="px-3 py-1.5 font-medium">Component</th>
                <th className="px-3 py-1.5 font-medium text-right whitespace-nowrap">Lines, last hour</th>
                <th className="px-3 py-1.5 font-medium">Last line</th>
              </tr>
            </thead>
            <tbody>
              {s.components.map((c) => {
                const active = pick?.namespace === c.namespace && pick?.component === c.component;
                const choose = () => 
                  setPick({
                    namespace: c.namespace,
                    component: c.component,
                    opensOn: openingRange(c.lastLineAt, Date.now()),
                  });
                return (
                  <tr
                    key={`${c.namespace}/${c.component}`}
                    className={`cursor-pointer border-t border-border hover:bg-muted/60 ${active ? "bg-muted" : ""}`}
                    onClick={choose}
                  >
                    <td className="px-3 py-1.5 font-mono whitespace-nowrap">{c.namespace}</td>
                    <td className="px-3 py-1.5 font-mono whitespace-nowrap">
                      {/* The row's click reaches here too; the button is what a keyboard reaches. */}
                      <button type="button" aria-pressed={active} className={`underline-offset-2 hover:underline ${active ? "font-bold" : ""}`}>
                        {c.component}
                      </button>
                    </td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{c.linesLastHour ?? "unknown"}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap">
                      {c.lastLineAt ? new Date(c.lastLineAt).toLocaleString() : "unknown"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {pick ? (
        <Lines key={`${pick.namespace}/${pick.component}`} {...pick} />
      ) : (
        s.components.length > 0 && <p className="text-sm text-muted-foreground">Select a component to read its lines.</p>
      )}
    </div>
  );
}

/** The range a component opens on: 24 h, or 7 days when its last line is older
 *  than that (or unknown) — a component stopped for two days is not "no line". */
export function openingRange(lastLineAt: string | null, now: number): Since {
  return lastLineAt && now - Date.parse(lastLineAt) < 23 * 3600 * 1000 ? "24h" : "7d";
}

function Lines({ namespace, component, opensOn }: { namespace: string; component: string; opensOn: Since }) {
  const [since, setSince] = React.useState<Since>(opensOn);
  const [typed, setTyped] = React.useState("");
  const [filter, setFilter] = React.useState("");
  const q = useQuery({
    queryKey: ["stored-logs", "lines", namespace, component, since, filter],
    queryFn: () => {
      const params = new URLSearchParams({ namespace, component, since, limit: String(DEFAULT_LINES) });
      if (filter) params.set("filter", filter);
      return getJson<StoredLines>(`/api/logs/store/lines?${params}`);
    },
    staleTime: 0,
    retry: false,
  });
  // Open on the newest lines, which are at the end.
  const boxRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [q.data]);

  return (
    <div className="space-y-2">
      <form
        className="flex flex-wrap items-center gap-2 text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed === filter) void q.refetch();
          else setFilter(typed);
        }}
      >
        <span className="font-mono break-all">{namespace}/{component}</span>
        <select
          aria-label="Time range"
          value={since}
          onChange={(e) => setSince(e.target.value as Since)}
          className="rounded-md border border-border bg-background px-2 py-1"
        >
          {SINCE_CHOICES.map((c) => <option key={c} value={c}>last {c}</option>)}
        </select>
        <input
          aria-label="Text the lines contain"
          value={typed}
          maxLength={MAX_FILTER_LEN}
          onChange={(e) => setTyped(e.target.value)}
          placeholder="contains… (Enter)"
          className="min-w-0 rounded-md border border-border bg-background px-2 py-1"
        />
        <RefreshButton onClick={() => void q.refetch()} busy={q.isFetching} label="Reload" />
      </form>
      {q.error ? (
        <Problem title="These lines cannot be read.">{q.error.message}.</Problem>
      ) : (
        <>
          {q.data?.truncated && (
            <p className="text-xs text-muted-foreground">
              The newest {q.data.lines.length} lines of this range; older ones are not shown.
            </p>
          )}
          <div
            ref={boxRef}
            data-testid="stored-lines"
            tabIndex={0}
            className="h-[520px] overflow-auto rounded-md border border-border bg-black/90 p-3 font-mono text-xs text-green-400 space-y-0.5"
          >
            {!q.data && <div className="text-muted-foreground">Loading…</div>}
            {q.data?.lines.length === 0 && (
              <div className="text-muted-foreground">
                No stored line in the last {since}{filter ? " contains this text" : ""}.
              </div>
            )}
            {q.data?.lines.map((l, i) => (
              <div key={i} className="whitespace-pre-wrap break-all leading-5">{l.ts}  {l.pod ?? ""}  {l.line}</div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

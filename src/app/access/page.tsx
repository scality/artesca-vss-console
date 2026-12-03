"use client";

import { useState } from "react";
import { redirect } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useKiosk } from "@/components/KioskProvider";
import { useAiFactoryUrl } from "@/components/BoxModeProvider";
import { Shell } from "@/components/Shell";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { isLoopback } from "@/lib/client-address";
import { ACCESS_RANGES, type AccessRange, type AccessResponse } from "@/lib/access-shared";
import type { AccessRow } from "@/lib/access-log";

const PARIS = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const STATE_STYLE: Record<string, string> = {
  pending: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  started: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  done: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  refused: "bg-red-500/15 text-red-700 dark:text-red-300",
  failed: "bg-red-500/15 text-red-700 dark:text-red-300",
  expired: "bg-muted text-muted-foreground",
};

async function fetchAccess(range: AccessRange, vssOnly: boolean, hideSelf: boolean): Promise<AccessResponse> {
  const q = new URLSearchParams({ range, ...(vssOnly ? { vss: "1" } : {}), ...(hideSelf ? { hideSelf: "1" } : {}) });
  const res = await fetch(`/api/access?${q}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body as AccessResponse;
}

/** An address a person can be told apart by: present and not the port-forward's loopback. */
function realAddress(r: AccessRow): string | null {
  return r.address && !isLoopback(r.address) ? r.address : null;
}

function runLink(aiFactoryUrl: string | null, runId: string): string | null {
  if (!aiFactoryUrl) return null;
  return `${aiFactoryUrl.replace(/\/+$/, "")}/api/runs/${encodeURIComponent(runId)}`;
}

export default function AccessPage() {
  const { kiosk } = useKiosk();
  if (kiosk) redirect("/");

  const [range, setRange] = useState<AccessRange>("24h");
  const [vssOnly, setVssOnly] = useState(false);
  const [hideSelf, setHideSelf] = useState(true);
  const aiFactoryUrl = useAiFactoryUrl();

  const { data, error, isLoading } = useQuery({
    queryKey: ["access", range, vssOnly, hideSelf],
    queryFn: () => fetchAccess(range, vssOnly, hideSelf),
    refetchInterval: 30_000,
  });

  const rows = data?.rows ?? [];
  const missingAddress = rows.some((r) => !realAddress(r) && r.state !== "expired");

  return (
    <Shell>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Console access</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Who used the console and when: every page view and every Start VSS request, kept 90 days (at most 50,000
            entries). Times are Paris time.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-sm">
          <div className="flex rounded-md border" role="group" aria-label="Time range">
            {(Object.keys(ACCESS_RANGES) as AccessRange[]).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={range === k}
                onClick={() => setRange(k)}
                className={cn(
                  "px-3 py-1.5 first:rounded-l-md last:rounded-r-md",
                  range === k ? "bg-primary text-primary-foreground" : "hover:bg-muted",
                )}
              >
                {ACCESS_RANGES[k].label}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={vssOnly} onChange={(e) => setVssOnly(e.target.checked)} />
            VSS requests only
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={hideSelf} onChange={(e) => setHideSelf(e.target.checked)} />
            Hide views of this page
          </label>
          {data && (
            <span className="text-muted-foreground">
              {data.total > rows.length ? `newest ${rows.length} of ${data.total}` : `${data.total} entries`}
            </span>
          )}
        </div>

        {data && (missingAddress || !data.peerHeaderInstalled) && (
          <div role="note" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            <p className="font-medium">Address not available on this access path.</p>
            <p className="mt-1 text-muted-foreground">
              {data.peerHeaderInstalled
                ? "The console is reached through kubectl port-forward, so every request arrives from 127.0.0.1 inside the pod and the person's address never reaches it."
                : "This server is not recording socket addresses."}{" "}
              To record real addresses, reach the console through an ingress or a reverse proxy in front of the kiosk
              browser that sets X-Forwarded-For, and list that proxy&apos;s address in CONSOLE_TRUSTED_PROXIES
              {data.trustedProxies > 0 ? ` (${data.trustedProxies} listed)` : " (none listed)"}.
            </p>
          </div>
        )}

        {error && (
          <p className="text-sm text-destructive">Could not read the access log: {(error as Error).message}</p>
        )}

        <Card>
          <CardContent className="px-0 py-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Page</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Browser / OS</TableHead>
                  <TableHead>Tab</TableHead>
                  <TableHead>Address</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-muted-foreground">
                      Loading…
                    </TableCell>
                  </TableRow>
                )}
                {data && rows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-muted-foreground">
                      No access in this range.
                    </TableCell>
                  </TableRow>
                )}
                {rows.map((r) => {
                  const vss = r.kind === "vss-request";
                  const addr = realAddress(r);
                  const link = vss && r.runId ? runLink(aiFactoryUrl, r.runId) : null;
                  return (
                    <TableRow key={r.id} data-kind={r.kind} className={cn(vss && "bg-amber-500/5 font-medium")}>
                      <TableCell className="whitespace-nowrap font-mono text-xs">{PARIS.format(new Date(r.time))}</TableCell>
                      <TableCell className="font-mono text-xs">{r.page ?? "—"}</TableCell>
                      <TableCell>
                        {vss ? (
                          <div className="space-y-0.5">
                            <span>Start VSS request </span>
                            <span className={cn("rounded px-1.5 py-0.5 text-xs", STATE_STYLE[r.state ?? ""] ?? "bg-muted")}>
                              {r.state}
                            </span>
                            {r.runId &&
                              (link ? (
                                <a href={link} target="_blank" rel="noreferrer" className="ml-2 text-xs underline">
                                  run result
                                </a>
                              ) : (
                                <span className="ml-2 font-mono text-xs text-muted-foreground">run {r.runId}</span>
                              ))}
                            {r.message && <div className="text-xs font-normal text-muted-foreground">{r.message}</div>}
                          </div>
                        ) : (
                          <span className="text-muted-foreground">view{r.via === "navigation" ? " (in-app)" : ""}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs">{r.ua ?? "—"}</TableCell>
                      <TableCell className="font-mono text-xs">{r.tab ?? "—"}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {addr ?? (
                          <span
                            className="font-sans text-muted-foreground"
                            title={r.address ? `the request came from ${r.address} inside the pod` : undefined}
                          >
                            not available
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </Shell>
  );
}

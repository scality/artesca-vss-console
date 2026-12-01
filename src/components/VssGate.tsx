"use client";

import * as React from "react";
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { CirclePause, ExternalLink, HelpCircle, Loader2, RefreshCw } from "lucide-react";
import { useAiFactoryUrl } from "@/components/BoxModeProvider";
import { StartVssBanner } from "@/components/StartVssBanner";
import { VSS_STATUS_POLL_MS, type VssState, type VssStatus } from "@/lib/vss-status-shared";

// Pages that show live VSS state (per-camera recording, ingestion and VLM
// status, the live pipeline) render it only while VSS runs: the box in `vss`
// mode and every VSS GPU workload ready (src/lib/vss-status-shared.ts). Any
// other time those statuses are wrong by construction — every camera reads
// NOT RECORDING when the recorder is at 0 — so the gate shows the state and
// what to do instead, and polls until VSS runs, then mounts the live view.

const STATES: readonly VssState[] = ["running", "llm", "starting", "unknown"];

/** Polls GET /api/vss-status. null until the first answer; a failed or
 *  malformed answer is `unknown`, never `running`. */
export function useVssStatus(): VssStatus | null {
  const { data } = useQuery({
    queryKey: ["vss-status"],
    queryFn: async (): Promise<VssStatus> => {
      const res = await fetch("/api/vss-status", { cache: "no-store" });
      if (!res.ok) return unknownStatus(`the console could not say whether VSS runs (HTTP ${res.status})`);
      const body = (await res.json().catch(() => null)) as Partial<VssStatus> | null;
      if (!body || !STATES.includes(body.state as VssState) || typeof body.message !== "string") {
        return unknownStatus("the console answered GET /api/vss-status with an unexpected body");
      }
      return { state: body.state as VssState, mode: body.mode ?? "vss", message: body.message, workloads: body.workloads ?? [] };
    },
    refetchInterval: VSS_STATUS_POLL_MS,
    staleTime: VSS_STATUS_POLL_MS / 3,
    retry: false,
  });
  return data ?? null;
}

function unknownStatus(why: string): VssStatus {
  return { state: "unknown", mode: "vss", message: `VSS state unknown: ${why}`, workloads: [] };
}

/** What the operator should do, per state. */
function advice(state: VssState, subject: string): string {
  switch (state) {
    case "llm":
      return `${subject} is shown only while VSS runs. Switch the box back to VSS in the AI Factory; VSS takes about 5 minutes to be ready after a switch.`;
    case "starting":
      return `${subject} would read as faults until every VSS workload is ready — about 5 minutes after a switch to VSS. Wait; if a workload stays at 0, check the AI Factory.`;
    case "unknown":
      return `${subject} is hidden because the console cannot tell whether VSS runs, so it cannot vouch for it.`;
    default:
      return "";
  }
}

/** The notice shown in place of live VSS state. Presentational. */
export function VssNotice({
  status,
  subject,
  aiFactoryUrl,
  compact = false,
  onShowAnyway,
}: {
  status: VssStatus | null;
  /** What is hidden, as a sentence subject: "Live camera status". */
  subject: string;
  aiFactoryUrl: string | null;
  /** One line, for a page that keeps its other content (incident history). */
  compact?: boolean;
  /** Offered in `unknown` only: render the live view regardless. */
  onShowAnyway?: () => void;
}) {
  if (!status) {
    return (
      <div data-testid="vss-gate-notice" data-state="checking" className="flex items-center gap-2 py-8 justify-center text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        Checking whether VSS is running…
      </div>
    );
  }
  if (status.state === "running") return null;
  const Icon = status.state === "unknown" ? HelpCircle : status.state === "llm" ? CirclePause : RefreshCw;
  const link =
    aiFactoryUrl && status.state !== "unknown" ? (
      <a
        href={aiFactoryUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 font-medium underline underline-offset-2 hover:text-amber-900"
      >
        Open the AI Factory
        <ExternalLink className="h-3.5 w-3.5" aria-hidden />
      </a>
    ) : null;

  if (compact) {
    return (
      <div
        role="status"
        data-testid="vss-gate-notice"
        data-state={status.state}
        className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="font-medium">{/[.…]$/.test(status.message) ? status.message : `${status.message}.`}</span>
        <span>{subject} resumes when VSS runs.</span>
        {link}
      </div>
    );
  }

  return (
    <div
      role="status"
      data-testid="vss-gate-notice"
      data-state={status.state}
      className="rounded-md border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900 space-y-2"
    >
      <div className="flex items-center gap-2">
        <Icon className={`h-5 w-5 shrink-0 ${status.state === "starting" ? "animate-spin [animation-duration:3s]" : ""}`} aria-hidden />
        <h2 className="text-base font-semibold">{status.message}</h2>
      </div>
      <p>{advice(status.state, subject)}</p>
      <p className="text-xs text-amber-800">This page checks every {VSS_STATUS_POLL_MS / 1000} s and shows the live view as soon as VSS runs.</p>
      <div className="flex flex-wrap items-center gap-4">
        {link}
        {status.state === "unknown" && onShowAnyway && (
          <button
            type="button"
            onClick={onShowAnyway}
            className="font-medium underline underline-offset-2 hover:text-amber-950"
            title="Render the live view without knowing whether VSS runs. Its statuses may be wrong."
          >
            Show the live view anyway
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Renders `children` (the live view) only while VSS runs. Otherwise renders the
 * notice through `renderNotLive` — a page wraps it in its Shell, or adds
 * content that holds no live state beside it (the camera configuration).
 *
 * `resetKeys`: queries of the live view dropped while VSS is not running, so
 * the live view mounts on a fresh read rather than on a cache filled before or
 * during the outage.
 */
export function VssGate({
  subject,
  children,
  renderNotLive = (notice) => notice,
  resetKeys = [],
}: {
  subject: string;
  children: React.ReactNode;
  renderNotLive?: (notice: React.ReactNode, status: VssStatus | null) => React.ReactNode;
  resetKeys?: QueryKey[];
}) {
  const status = useVssStatus();
  const aiFactoryUrl = useAiFactoryUrl();
  const queryClient = useQueryClient();
  const [showAnyway, setShowAnyway] = React.useState(false);
  const running = status?.state === "running";
  const live = running || (showAnyway && status?.state === "unknown");

  const keys = JSON.stringify(resetKeys);
  React.useEffect(() => {
    if (live) return;
    for (const queryKey of JSON.parse(keys) as QueryKey[]) queryClient.removeQueries({ queryKey });
  }, [live, keys, queryClient]);
  // A later `unknown` asks again: the override does not outlive the state it
  // was given for (state adjusted during render, not in an effect).
  const [seenState, setSeenState] = React.useState(status?.state);
  if (status?.state !== seenState) {
    setSeenState(status?.state);
    if (status?.state !== "unknown") setShowAnyway(false);
  }

  if (live) return <>{children}</>;
  return (
    <>
      {renderNotLive(
        <>
          {/* Renders only while the box is in llm mode (and not in kiosk mode). */}
          <StartVssBanner />
          <VssNotice status={status} subject={subject} aiFactoryUrl={aiFactoryUrl} onShowAnyway={() => setShowAnyway(true)} />
        </>,
        status,
      )}
    </>
  );
}

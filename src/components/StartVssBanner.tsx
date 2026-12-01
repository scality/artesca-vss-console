"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CirclePause, Loader2, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useKiosk } from "@/components/KioskProvider";
import { useBoxMode } from "@/components/BoxModeProvider";
import { tabId } from "@/components/VisitBeacon";
import type { BoxMode } from "@/lib/box-mode-shared";
import type { VssRequestStatus } from "@/lib/vss-request-shared";

// While the AI Factory has the box in a mode other than `vss`, a person can ask
// for VSS back. The console records the request (POST /api/vss-request) and
// switches nothing: the AI Factory polls the request, runs its switch and
// acknowledges. A button a person presses, never a page view, because a tab left
// open must not take the box from whoever else is using it. Shown on the pages
// gated on VSS running and on the Overview; hidden in kiosk mode, where the kiosk
// guard refuses the request.
//
// The owner's rule for this text: it never mentions the LLM. A refusal or failure
// message from the AI Factory that names it is replaced by the plain sentence
// (the detail stays in the visit journal).

export const START_VSS_HEADLINE = "VSS is not running.";
export const START_VSS_CONFIRM_TITLE = "Start VSS?";
export const START_VSS_CONFIRM = "It takes about 5 minutes to be ready.";
export const START_VSS_STATES = {
  pending: "Start requested — VSS starts within a minute.",
  started: "VSS is starting…",
  done: "VSS started — this page follows within a few seconds.",
  expired: "VSS did not start — try again.",
  notStarted: "VSS could not be started.",
} as const;

/** "VSS could not be started: <message>", or the bare sentence when there is no message or it names the LLM. */
export function notStartedText(message: string | undefined): string {
  const m = message?.trim();
  if (!m || /llm/i.test(m)) return START_VSS_STATES.notStarted;
  return `VSS could not be started: ${m}`;
}

/** Faster while a request is in flight, so its state follows the AI Factory closely. */
const POLL_ACTIVE_MS = 5_000;
const POLL_IDLE_MS = 15_000;

export interface RequestLine {
  text: string | null;
  tone: "info" | "error";
  /** Whether the button is offered: not while a request is pending, started or just done. */
  canStart: boolean;
}

/**
 * What the banner says about the latest request. A finished request older than
 * the box's last switch is history (the box left vss since) and
 * says nothing. Pure.
 */
export function requestLine(last: VssRequestStatus["last"], boxMode: Pick<BoxMode, "updatedAt"> | null): RequestLine {
  if (!last) return { text: null, tone: "info", canStart: true };
  if (last.state === "pending") return { text: START_VSS_STATES.pending, tone: "info", canStart: false };
  if (last.state === "started") return { text: START_VSS_STATES.started, tone: "info", canStart: false };
  const switchedAt = boxMode?.updatedAt ? Date.parse(boxMode.updatedAt) : NaN;
  if (Number.isFinite(switchedAt) && switchedAt > Date.parse(last.updatedAt)) return { text: null, tone: "info", canStart: true };
  switch (last.state) {
    case "done":
      return { text: START_VSS_STATES.done, tone: "info", canStart: false };
    case "expired":
      return { text: START_VSS_STATES.expired, tone: "error", canStart: true };
    case "refused":
    case "failed":
      return { text: notStartedText(last.message), tone: "error", canStart: true };
  }
}

function useVssRequest(): VssRequestStatus | null {
  const { data } = useQuery({
    queryKey: ["vss-request"],
    queryFn: async (): Promise<VssRequestStatus | null> => {
      const res = await fetch("/api/vss-request", { cache: "no-store" });
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as VssRequestStatus | null;
      return body && "last" in body ? body : null;
    },
    refetchInterval: (q) => {
      const s = (q.state.data as VssRequestStatus | null | undefined)?.last?.state;
      return s === "pending" || s === "started" || s === "done" ? POLL_ACTIVE_MS : POLL_IDLE_MS;
    },
    staleTime: POLL_ACTIVE_MS / 2,
    retry: false,
  });
  return data ?? null;
}

/** The banner; renders nothing while the mode is `vss` or not yet known, or in kiosk mode. */
export function StartVssBanner() {
  const { kiosk } = useKiosk();
  const boxMode = useBoxMode();
  if (kiosk || !boxMode || boxMode.mode === "vss") return null;
  return <StartVssPanel boxMode={boxMode} />;
}

function StartVssPanel({ boxMode }: { boxMode: BoxMode }) {
  const status = useVssRequest();
  const queryClient = useQueryClient();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const line = requestLine(status?.last ?? null, boxMode);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/vss-request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ page: window.location.pathname, tab: tabId() ?? undefined }),
      });
      if (res.status === 409) {
        // The mode record already says vss: the pages come back on the next read.
        await queryClient.invalidateQueries({ queryKey: ["box-mode"] });
        await queryClient.invalidateQueries({ queryKey: ["vss-status"] });
      } else if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(`The request was not recorded (HTTP ${res.status}${body?.error ? `: ${body.error}` : ""}).`);
      }
      await queryClient.invalidateQueries({ queryKey: ["vss-request"] });
    } catch (err) {
      setError(`The request was not recorded: ${err instanceof Error ? err.message : String(err)}.`);
    } finally {
      setBusy(false);
      setOpen(false);
    }
  }

  return (
    <div
      role="status"
      data-testid="start-vss-banner"
      data-request-state={status?.last?.state ?? "none"}
      className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
    >
      <CirclePause className="h-4 w-4 shrink-0" aria-hidden />
      <span className="font-medium">{START_VSS_HEADLINE}</span>
      {line.text && (
        <span data-testid="start-vss-state" className={line.tone === "error" ? "text-red-700" : "text-amber-800"}>
          {line.text}
        </span>
      )}
      {error && (
        <span data-testid="start-vss-error" className="text-red-700">
          {error}
        </span>
      )}
      {line.canStart && (
        <Button
          type="button"
          size="sm"
          className="ml-auto"
          data-testid="start-vss-button"
          disabled={busy}
          onClick={() => setOpen(true)}
        >
          <Play className="mr-1 h-3.5 w-3.5" aria-hidden />
          Start VSS
        </Button>
      )}
      <Dialog open={open} onOpenChange={(o) => !busy && setOpen(o)}>
        <DialogContent data-testid="start-vss-confirm">
          <DialogHeader>
            <DialogTitle>{START_VSS_CONFIRM_TITLE}</DialogTitle>
            <DialogDescription>{START_VSS_CONFIRM}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="button" data-testid="start-vss-confirm-button" disabled={busy} onClick={() => void confirm()}>
              {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden />}
              Start VSS
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

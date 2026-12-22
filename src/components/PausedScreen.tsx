"use client";

import Link from "next/link";
import { CirclePause } from "lucide-react";
import { PAUSED_HEADLINE, type BoxMode } from "@/lib/box-mode-shared";
import { StartVssPanel } from "@/components/StartVssPanel";

/**
 * The whole console while the box is not in `vss` mode (operator view): the
 * AI Factory's GPU switch has the VSS GPU workloads scaled to 0, so every live
 * signal would read as a fault that is by design. Rather than a dashboard of
 * expected failures, the console becomes this one screen — the pause, the way
 * back (Start VSS), and when the switch happened. Shell renders it instead of
 * the page; the kiosk keeps its own full-screen notice (BoxModeBanner), which
 * offers no button because the kiosk guard refuses the request. One link leads
 * to the stored logs, the one view that stays readable meanwhile: they are most
 * useful when the stack is stopped.
 *
 * The owner's rules: the UI never mentions the LLM nor the mode's name, and it
 * never links to the AI Factory — a person who needs it knows its address, and
 * the Start VSS button is the way back from here. The brand stays prominent:
 * the Scality wordmark + product line, centred above the pause (the wordmark
 * asset is the one for dark surfaces, so the block carries its own dark bg).
 */
export function PausedScreen({ boxMode }: { boxMode: BoxMode }) {
  const since = boxMode.updatedAt ? new Date(boxMode.updatedAt) : null;
  const sinceText = since && !Number.isNaN(since.getTime()) ? since.toLocaleString() : null;

  return (
    <div
      role="alert"
      data-testid="box-mode-pause"
      className="flex min-h-screen flex-col items-center justify-center gap-6 bg-background p-8 text-center"
    >
      <div className="flex items-center gap-3 rounded-lg bg-brand-near-black px-5 py-3">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/brand/scality_logo_linear_dark.png" alt="Scality" className="h-7 w-auto object-contain" />
        <span className="eyebrow text-[11px] text-brand-teal-light">ARTESCA × Pyramid × NVIDIA VSS</span>
      </div>
      <CirclePause className="h-16 w-16 text-amber-600" aria-hidden />
      <h1 className="max-w-3xl text-4xl font-semibold text-foreground" style={{ fontFamily: "var(--font-display)" }}>
        {PAUSED_HEADLINE}
      </h1>
      <p className="max-w-2xl text-lg text-muted-foreground">
        Live video analysis resumes when the box is switched back to VSS.
      </p>
      <StartVssPanel boxMode={boxMode} />
      {sinceText && <p className="text-xs text-muted-foreground">Since {sinceText}.</p>}
      <Link
        href="/logs?tab=stored"
        className="text-sm font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
      >
        Read the stored logs
      </Link>
    </div>
  );
}
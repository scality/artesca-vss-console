"use client";

import { CirclePause } from "lucide-react";
import { isBoxPaused, PAUSED_HEADLINE, type BoxMode } from "@/lib/box-mode-shared";

/**
 * Shown in kiosk mode only, while the box is not in `vss` mode: the AI
 * Factory's GPU switch has the VSS GPU workloads scaled to 0, so a showroom
 * wall of empty panels reads as broken, not as "switched" — this is the
 * full-screen notice instead. The operator view gets the whole-console pause
 * screen (PausedScreen, rendered by Shell), which carries the Start VSS
 * button; the kiosk notice offers no button because the kiosk guard refuses
 * the request.
 *
 * Not the mode's name: the UI never mentions the LLM (box-mode-shared.ts), and
 * it never links to the AI Factory either.
 */
export function BoxModeBanner({
  boxMode,
  kiosk,
}: {
  boxMode: BoxMode | null;
  kiosk: boolean;
}) {
  if (!kiosk || !boxMode || !isBoxPaused(boxMode)) return null;
  const headline = PAUSED_HEADLINE;
  const since = boxMode.updatedAt ? new Date(boxMode.updatedAt) : null;
  const sinceText = since && !Number.isNaN(since.getTime()) ? since.toLocaleString() : null;
  const detail = sinceText ? `Since ${sinceText}.` : null;

  return (
    <div
      role="alert"
      data-testid="box-mode-kiosk-notice"
      className="fixed inset-0 z-40 flex flex-col items-center justify-center gap-6 bg-background/95 p-8 text-center backdrop-blur"
    >
      <div className="flex items-center gap-3 rounded-lg bg-brand-near-black px-5 py-3">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/brand/scality_logo_linear_dark.png" alt="Scality" className="h-7 w-auto object-contain" />
        <span className="eyebrow text-[11px] text-brand-teal-light">ARTESCA × Pyramid × NVIDIA VSS</span>
      </div>
      <CirclePause className="h-16 w-16 text-amber-600" aria-hidden />
      <h1 className="max-w-3xl text-4xl font-semibold text-foreground" style={{ fontFamily: "var(--font-display)" }}>
        {headline}
      </h1>
      <p className="max-w-2xl text-lg text-muted-foreground">
        Live video analysis resumes when the box is switched back to VSS.
      </p>
      {detail && <p className="text-xs text-muted-foreground">{detail}</p>}
    </div>
  );
}
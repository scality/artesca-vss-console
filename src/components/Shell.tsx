"use client";

import { useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { LogOut } from "lucide-react";
import { useKiosk } from "./KioskProvider";
import { useBoxMode } from "./BoxModeProvider";
import { isBoxPaused, PAUSED_HEADLINE } from "@/lib/box-mode-shared";
import { BoxModeBanner } from "./BoxModeBanner";
import { PausedScreen } from "./PausedScreen";
import { Nav } from "./Nav";
import { PortalHeader } from "./brand/PortalHeader";
import { useScrollbarAutohide } from "@/hooks/use-scrollbar-autohide";
import { cn } from "@/lib/utils";

interface ShellProps {
  children: React.ReactNode;
  className?: string;
  /** This view stays readable while the box is paused: it holds no live state
   *  (the stored logs). It then renders under the header, without the sidebar —
   *  every other page is the pause screen. */
  readableWhilePaused?: boolean;
}

/** Sidebar scroll offset, kept per tab. Every page renders its own Shell, so
 *  without it the sidebar jumps back to the top on each navigation and reload. */
const SIDEBAR_SCROLL_KEY = "console:sidebar:scrollTop";
/** PortalHeader's height until it is measured: py-3, the h-6 logo, its 1px border. */
const HEADER_HEIGHT_FALLBACK = "calc(3rem + 1px)";

export function Shell({ children, className, readableWhilePaused = false }: ShellProps) {
  const { kiosk } = useKiosk();
  const pathname = usePathname();
  const boxMode = useBoxMode();
  const rootRef = useRef<HTMLDivElement>(null);
  const navScrollRef = useRef<HTMLDivElement>(null);
  const [headerHeight, setHeaderHeight] = useState(HEADER_HEIGHT_FALLBACK);
  useScrollbarAutohide(navScrollRef);

  // The sidebar sticks right under the sticky header, so it needs its height.
  useLayoutEffect(() => {
    const header = rootRef.current?.querySelector("header");
    if (!header) return;
    const measure = () => setHeaderHeight(`${header.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [kiosk]);

  // Restore the sidebar's offset before paint, save it while it scrolls.
  useLayoutEffect(() => {
    const el = navScrollRef.current;
    if (!el) return;
    try {
      el.scrollTop = Number(sessionStorage.getItem(SIDEBAR_SCROLL_KEY)) || 0;
    } catch {
      // storage blocked: start at the top
    }
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        try {
          sessionStorage.setItem(SIDEBAR_SCROLL_KEY, String(el.scrollTop));
        } catch {
          // storage blocked: nothing to keep
        }
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, [kiosk]);

  // While the AI Factory has the box in another GPU mode, the operator view is
  // the pause screen alone — no header, no nav, no dashboard of expected
  // failures. Kiosk keeps its own full-screen notice (BoxModeBanner below);
  // Exit kiosk stays above it. The mode poll lives here, so the console comes
  // back by itself when the box switches to vss.
  const paused = !kiosk && !!boxMode && isBoxPaused(boxMode);
  if (paused && !readableWhilePaused) {
    return <PausedScreen boxMode={boxMode} />;
  }

  return (
    <div ref={rootRef} className="flex min-h-screen flex-col bg-background">
      {!kiosk && (
        <PortalHeader eyebrow="ARTESCA × Pyramid × NVIDIA VSS" homeHref="/">
          <span
            className="ml-auto shrink-0 rounded bg-brand-indigo/40 px-1.5 py-0.5 text-[10px] font-semibold text-brand-teal-light"
            style={{ fontFamily: "var(--font-display)" }}
          >
            :8800
          </span>
        </PortalHeader>
      )}

      {/* Kiosk mode only: the full-screen pause notice (the operator view is
          PausedScreen above, never this strip). */}
      <BoxModeBanner boxMode={boxMode} kiosk={kiosk} />

      <div className="flex flex-1">
        {/* Sticky under the header with a scroll area of its own: the page
            scrolls without taking the sidebar along, and the sidebar's end
            does not hand the wheel on to the page (overscroll-contain). */}
        {!kiosk && !paused && (
          <aside
            className="sticky flex w-60 shrink-0 flex-col self-start border-r border-border bg-brand-white"
            style={{ top: headerHeight, height: `calc(100dvh - ${headerHeight})` }}
          >
            <div ref={navScrollRef} className="scroll-autohide flex-1 overflow-y-auto overscroll-contain">
              <Nav />
            </div>
          </aside>
        )}

        <main className={cn("flex-1 p-6", paused && "min-w-0", className)}>
          {paused && (
            <p
              role="status"
              data-testid="paused-readable-notice"
              className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
            >
              <span className="font-medium">{PAUSED_HEADLINE}</span> This view stays readable.{" "}
              <Link href="/" className="font-medium underline underline-offset-2">
                Back to the pause screen
              </Link>
            </p>
          )}
          {children}
        </main>
      </div>

      {/* Kiosk exit — the only visible chrome in kiosk mode. A plain <a> (full
          navigation) so the middleware processes ?mode=normal and clears the
          HttpOnly kiosk cookie server-side. Corner-anchored to stay out of the
          showroom display. */}
      {kiosk && (
        <a
          href={`${pathname}?mode=normal`}
          title="Leave kiosk mode and return to the operator view"
          className="fixed bottom-4 right-4 z-50 inline-flex items-center gap-1.5 rounded-full border border-border bg-card/90 px-3 py-1.5 text-xs font-medium text-muted-foreground shadow-sm backdrop-blur transition-colors hover:bg-card hover:text-foreground"
        >
          <LogOut className="h-3.5 w-3.5" />
          Exit kiosk
        </a>
      )}
    </div>
  );
}

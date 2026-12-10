// AI Factory is nowhere in the UI: no sidebar link, no link in the kiosk
// notice — and the operator pause screen (PausedScreen, rendered by Shell)
// carries none either. AI_FACTORY_URL still configures CLUSTER.aiFactory.url
// (/access deep-links a run result with it), but no console view offers the
// AI Factory itself: a person who needs it knows its address, and the pause
// screen's Start VSS button is the way back from there.
import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BoxMode } from "@/lib/box-mode-shared";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

import { Nav } from "@/components/Nav";
import { BoxModeBanner } from "@/components/BoxModeBanner";

const PAUSED: BoxMode = { mode: "llm", updatedAt: null, source: "configmap", reason: null };
const SET = "http://ai-factory.example:4090";

const nav = () => renderToStaticMarkup(<Nav />);
const banner = (kiosk: boolean) => renderToStaticMarkup(<BoxModeBanner boxMode={PAUSED} kiosk={kiosk} />);

describe("AI Factory is nowhere in the UI", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("the sidebar carries no AI Factory link", () => {
    expect(nav()).not.toContain("AI Factory");
  });

  it("the kiosk notice names the pause and links to nothing", () => {
    const markup = banner(true);
    // The pause itself is still announced.
    expect(markup).toContain("VSS is not running.");
    expect(markup).not.toContain("AI Factory");
    expect(markup).not.toContain("<a ");
    // The mode's name never reaches the screen either.
    expect(markup).not.toMatch(/llm/i);
  });

  it("outside kiosk the banner renders nothing: Shell swaps in PausedScreen", () => {
    expect(banner(false)).toBe("");
  });

  it("CLUSTER.aiFactory.url is null unless AI_FACTORY_URL is an absolute http(s) URL", async () => {
    vi.stubEnv("AI_FACTORY_URL", "");
    expect((await import("@/lib/cluster-refs")).CLUSTER.aiFactory.url).toBeNull();
    vi.resetModules();
    vi.stubEnv("AI_FACTORY_URL", "javascript:alert(1)");
    expect((await import("@/lib/cluster-refs")).CLUSTER.aiFactory.url).toBeNull();
    vi.resetModules();
    vi.stubEnv("AI_FACTORY_URL", SET);
    expect((await import("@/lib/cluster-refs")).CLUSTER.aiFactory.url).toBe(SET);
  });
});
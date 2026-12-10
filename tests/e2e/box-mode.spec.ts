// The AI Factory GPU mode as an operator sees it: the full-screen pause screen
// (PausedScreen) on every page while the box is not in `vss` mode, the
// full-screen notice in kiosk mode, and no AI Factory link anywhere in the UI.
//
// /api/box-mode is stubbed in the browser, so the spec is independent of any
// cluster; the server-side reader is covered by tests/unit/box-mode.test.ts.
import { test, expect, type Page } from "@playwright/test";

const LLM = { mode: "llm", updatedAt: "2026-10-01T10:40:29.227Z", source: "configmap", reason: null };
const VSS = { mode: "vss", updatedAt: null, source: "absent", reason: "ConfigMap ai-factory/gpu-mode not found" };

async function stubBoxMode(page: Page, body: object) {
  await page.route("**/api/box-mode", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }),
  );
}

async function setKioskCookie(page: Page) {
  await page.context().addCookies([{ name: "kiosk", value: "1", domain: "localhost", path: "/" }]);
}

test.describe("box GPU mode", () => {
  // Cold SSR of a page runs the cluster probes, which time out with no cluster
  // (see kiosk.spec.ts); /about is the lightest page that renders the Shell.
  test.beforeEach(() => test.setTimeout(45_000));

  test("llm mode: the whole console is the pause screen, with Start VSS and no AI Factory link", async ({ page }) => {
    await stubBoxMode(page, LLM);
    await page.goto("/about");
    const screen = page.getByTestId("box-mode-pause");
    await expect(screen).toBeVisible({ timeout: 20_000 });
    await expect(screen.getByRole("heading")).toHaveText("VSS is not running.");
    // The brand stays prominent above the pause.
    await expect(screen.getByAltText("Scality")).toBeVisible();
    await expect(screen.getByText("ARTESCA × Pyramid × NVIDIA VSS")).toBeVisible();
    await expect(screen).not.toContainText(/llm/i);
    await expect(screen).not.toContainText("AI Factory");
    await expect(screen.getByTestId("start-vss-button")).toBeVisible();
    // No dashboard, no header, no sidebar: the pause screen is the whole console.
    await expect(page.locator("nav")).toHaveCount(0);
    await expect(page.locator("header")).toHaveCount(0);
  });

  test("vss mode: the console renders, and no AI Factory link anywhere", async ({ page }) => {
    await stubBoxMode(page, VSS);
    const answered = page.waitForResponse("**/api/box-mode");
    await page.goto("/about");
    await answered;
    await expect(page.getByTestId("box-mode-pause")).toHaveCount(0);
    await expect(page.locator("nav")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("nav").getByRole("link", { name: /AI Factory/ })).toHaveCount(0);
    await expect(page.getByText("AI Factory")).toHaveCount(0);
  });

  test("llm mode in kiosk: a full-screen notice, with Exit kiosk still reachable", async ({ page }) => {
    await stubBoxMode(page, LLM);
    await setKioskCookie(page);
    await page.goto("/");
    const notice = page.getByTestId("box-mode-kiosk-notice");
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(notice.getByRole("heading")).toHaveText("VSS is not running.");
    await expect(notice.getByAltText("Scality")).toBeVisible();
    await expect(notice).not.toContainText("AI Factory");
    await expect(notice.getByRole("link")).toHaveCount(0);
    await expect(page.getByTestId("box-mode-pause")).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Exit kiosk/ })).toBeVisible();
  });
});
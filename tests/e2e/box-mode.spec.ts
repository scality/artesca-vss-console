// The AI Factory GPU mode as an operator sees it: the full-screen pause screen
// (PausedScreen) on every page but the stored logs while the box is not in `vss` mode, the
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

  // The pause screen's one link is the stored logs (next test).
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

  test("llm mode: the pause screen leads to the stored logs, the one tab that stays readable", async ({ page }) => {
    await stubBoxMode(page, LLM);
    await page.route("**/api/logs/store", (route) =>
      route.fulfill({
        json: {
          state: "ok", problem: null, warning: null, bucket: "logs", endpoint: null, retention: "2w",
          components: [{ namespace: "vss-base", component: "vss-agent", linesLastHour: 0, lastLineAt: "2026-10-01T10:40:00.000Z" }],
        },
      }),
    );
    await page.route("**/api/logs/store/lines?*", (route) =>
      route.fulfill({
        json: { truncated: false, lines: [{ ts: "2026-10-01T10:40:00.000Z", pod: "vss-agent-0", container: "c", line: "last words" }] },
      }),
    );
    await page.goto("/about");
    await page.getByTestId("box-mode-pause").getByRole("link", { name: "Read the stored logs" }).click();
    await expect(page.getByTestId("paused-readable-notice")).toContainText("VSS is not running.", { timeout: 20_000 });
    await page.getByRole("button", { name: "vss-agent" }).click();
    await expect(page.getByTestId("stored-lines")).toContainText("last words");
    // The live tab, one click away, is still the pause screen.
    await page.getByRole("tab", { name: "Pod logs" }).click();
    await expect(page.getByTestId("box-mode-pause")).toBeVisible();
    await expect(page).toHaveURL(/tab=pods/);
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
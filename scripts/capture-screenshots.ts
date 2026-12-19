/**
 * Capture README screenshots of the dashboard from a running gateway that has served traffic.
 *
 *   GATEWAY_ADMIN_TOKEN=... npx tsx scripts/capture-screenshots.ts
 *
 * Uses playwright-core with the locally installed Microsoft Edge (BROWSER_CHANNEL=chrome for
 * Chrome). The admin token is injected into sessionStorage before load - never put in the URL.
 */
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const base = process.env.GATEWAY_URL ?? "http://127.0.0.1:8787";
const token = process.env.GATEWAY_ADMIN_TOKEN;
const channel = process.env.BROWSER_CHANNEL ?? "msedge";
const out = "docs/screenshots";

async function main(): Promise<void> {
  if (!token) throw new Error("Set GATEWAY_ADMIN_TOKEN");
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ channel });
  for (const scheme of ["light", "dark"] as const) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      colorScheme: scheme,
    });
    await context.addInitScript((t: string) => {
      sessionStorage.setItem("gw_admin_token", t);
      localStorage.setItem("gw_window", "15m");
    }, token);
    const page = await context.newPage();
    await page.goto(`${base}/dashboard/`);
    await page.waitForSelector("#chart-requests svg");
    await page.waitForFunction("!document.querySelector('main.loading')"); // runs in the browser
    await page.locator("#auto").uncheck(); // freeze data while capturing
    await page.screenshot({ path: `${out}/dashboard-${scheme}.png`, fullPage: true });

    if (scheme === "light") {
      // Hover a busy interval to show the tooltip.
      const hits = page.locator("#chart-requests .hit");
      const count = await hits.count();
      await hits.nth(Math.max(0, count - 9)).hover();
      await page.waitForSelector("#tooltip:not([hidden])");
      const card = page.locator(".card.wide");
      await card.screenshot({ path: `${out}/requests-tooltip.png` });
    }
    await context.close();
  }
  await browser.close();
  console.log(`saved screenshots to ${out}/`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

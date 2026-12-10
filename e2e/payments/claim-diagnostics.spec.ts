import type { FrameLocator } from "@playwright/test";
import { test, expect } from "../host/fixture";
import { bootTerminal, charge, chargeAndPay, topUpIdHex, waitForSale } from "../host/flows";
import { buildCheque, randomCoins, topicFor } from "../host/payer";
import { restartOn } from "../screens/settings.helpers";
import { coinageLog } from "./cheques.helpers";

/**
 * What a merchant's log says about a coin claim (lib/debug/log-capture.ts,
 * lib/host/identity.ts, StallWatch in lib/payments/coinage/cheque-intake.ts):
 * which host it ran on, when the claim stalled and for how long, and that
 * this survives the merchant closing the app on a hung claim.
 */

/** CHEQUE_STALL_MS. */
const STALL_MS = 40_000;

/**
 * The exported log on Settings → Logs. Not any `pre`: the dev server's error
 * overlay (a known hydration warning on a direct load) brings its own.
 */
const exportedLog = (frame: FrameLocator) => frame.locator("pre").filter({ hasText: "T3RMINAL logs" });

test.describe("claim diagnostics", () => {
  test("the log names the host the terminal runs in", async ({ host, hostRuntime }) => {
    await bootTerminal(host);
    const frame = await restartOn(host, "/settings/logs");
    const log = exportedLog(frame);
    // The host is asked once its transport is up, which can be after the
    // screen took its snapshot: Refresh until the answer is in.
    // The test host's frame carries no webview mark, so: web-iframe.
    const truapi = 'wire=truapi env=web-iframe platform=Web name="Terminal test host" version=0 truapi=0';
    const expected =
      hostRuntime === "truapi"
        ? `${truapi} channel=transport`
        : hostRuntime === "truapi-web"
          ? `${truapi} channel=iframe`
          : "wire=codec1 env=web-iframe info=not asked on codec 1";
    await expect(async () => {
      await frame.getByRole("button", { name: "Refresh logs" }).click();
      await expect(log).toContainText(`host:     ${expected}`, { timeout: 1000 });
    }).toPass({ timeout: 30_000 });
    await expect(log).toContainText(`[Host] identity ${expected}`);
  });

  test("a sale that goes through says nothing of stalls or of a sale left behind", async ({ host }) => {
    const lines = coinageLog(host);
    const frame = await bootTerminal(host);
    const { req } = await chargeAndPay(host, frame, "4.20");
    await expect(frame.locator('[data-testid="payment-completed"]')).toHaveText("Payment received");
    await waitForSale(host, req.id);
    await lines.waitFor(/claim ok — paid/);
    await lines.waitFor(/armed: .* wire=(truapi|codec1)$/);
    expect(lines.lines.filter((l) => /stall|sale ended/.test(l))).toEqual([]);
  });

  test.describe("with the claims held by the host", () => {
    test.use({ hostOptions: { topUpScript: "manual" } });

    test("a stall is logged once, and so is the claim moving on", async ({ host }) => {
      test.setTimeout(150_000);
      const lines = coinageLog(host);
      const frame = await bootTerminal(host);
      const req = await charge(host, frame, "7.10");
      const since = host.mark();
      await host.injectStatement(topicFor(req.id), buildCheque(req, randomCoins(1)).data);
      const topUp = await host.waitForTopUp({ since });
      await host.emitTopUpStatus(topUp.idHex, { tag: "Detecting" });

      await expect(frame.locator('[data-testid="coins-claim-stalled"]')).toBeVisible({ timeout: STALL_MS + 10_000 });
      const id = topUpIdHex(req.id, 1).slice(2);
      await lines.waitFor(new RegExp(`claim stalled: waiting for coins 4\\ds, host quiet 4\\ds, topUpId=${id}$`));

      // A second cheque meanwhile repaints the screen: no second stall line.
      const before = lines.mark();
      await host.injectStatement(topicFor(req.id), buildCheque(req, randomCoins(2)).data);
      await lines.waitFor(/^\[coinage\] page: 1 statement/, before);
      await host.emitTopUpStatus(topUp.idHex, { tag: "Claiming" });
      await lines.waitFor(new RegExp(`claim moved on after a \\d+s stall \\(claiming\\), topUpId=${id}$`));
      await expect(frame.locator('[data-testid="coins-claim-stalled"]')).toHaveCount(0);
      expect(lines.lines.filter((l) => l.includes("claim stalled"))).toHaveLength(1);

      await host.emitTopUpStatus(topUp.idHex, { tag: "Claimed", finalized: true });
      await expect(frame.locator('[data-testid="payment-completed"]')).toHaveText("Payment received");
      expect(lines.lines.filter((l) => /sale ended/.test(l))).toEqual([]);
    });

    test("a stalled claim the merchant cancels is logged as still running at the host", async ({ host }) => {
      test.setTimeout(150_000);
      const lines = coinageLog(host);
      const frame = await bootTerminal(host);
      const req = await charge(host, frame, "8.40");
      const since = host.mark();
      await host.injectStatement(topicFor(req.id), buildCheque(req, randomCoins(1)).data);
      const topUp = await host.waitForTopUp({ since });
      await host.emitTopUpStatus(topUp.idHex, { tag: "Detecting" });
      await expect(frame.locator('[data-testid="coins-claim-stalled"]')).toBeVisible({ timeout: STALL_MS + 10_000 });

      await frame.locator('[data-testid="btn-cancel-transaction"]').click();
      await frame.locator('[data-testid="btn-cancel-modal-confirm"]').click();
      await expect(frame.locator('[data-testid="terminal-header"]')).toBeVisible();
      const id = topUpIdHex(req.id, 1).slice(2);
      await lines.waitFor(
        new RegExp(`sale ended with its claim still running at the host \\(stage=detecting, stalled=true, topUpId=${id}\\)`),
      );

      // The merchant's Cancel comes first in the log, then the claim's story.
      const logs = await restartOn(host, "/settings/logs");
      const text = (await exportedLog(logs).textContent()) ?? "";
      const cancelled = text.indexOf("merchant cancelled the sale");
      const ended = text.indexOf("sale ended with a claim running at the host");
      expect(cancelled).toBeGreaterThan(0);
      expect(ended).toBeGreaterThan(cancelled);
    });

    test("closing the app on a stalled claim keeps its story for the next launch's log", async ({ host }) => {
      test.setTimeout(150_000);
      const frame = await bootTerminal(host);
      const req = await charge(host, frame, "5.30");
      const since = host.mark();
      await host.injectStatement(topicFor(req.id), buildCheque(req, randomCoins(1)).data);
      const topUp = await host.waitForTopUp({ since });
      await host.emitTopUpStatus(topUp.idHex, { tag: "Detecting" });
      await expect(frame.locator('[data-testid="coins-claim-stalled"]')).toBeVisible({ timeout: STALL_MS + 10_000 });

      // The merchant gives up the way merchants do: closes the app and opens it again.
      const logs = await restartOn(host, "/settings/logs");
      const pre = exportedLog(logs);
      await expect(pre).toContainText(/kept: {5}on, \d+ line\(s\) from earlier sessions/);
      await expect(pre).toContainText("── earlier sessions:");
      const text = (await pre.textContent()) ?? "";
      const earlier = text.indexOf("── earlier sessions:");
      const now = text.indexOf("── this session ──");
      const id = topUpIdHex(req.id, 1).slice(2);
      for (const line of [
        `armed: id=${req.id}`,
        "status: detecting",
        "coins claim stalled waiting for coins",
        `topUpId=${id}`,
      ]) {
        const at = text.indexOf(line);
        expect(at, line).toBeGreaterThan(earlier);
        expect(at, line).toBeLessThan(now);
      }
      await expect(logs.getByText(/^[1-9]\d* entries this session$/)).toBeVisible();
    });
  });
});

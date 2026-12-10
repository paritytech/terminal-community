import type { FrameLocator } from "@playwright/test";
import { test, expect } from "../host/fixture";
import { WEB_HOST_NO_PAYMENTS, speaksTruApi } from "../host/protocol";
import { bootTerminal, chargeAndPay, enterAmount, storedSales, topUpIdHex, waitForSale } from "../host/flows";

/**
 * Top-up answers only the TrUAPI wire has: CallErrors rather than the
 * method's own refusals (lib/host/payments.ts truApiTopUpRefusal).
 *
 *   Unsupported  — a core that does not serve the V2 top-up this build sends
 *                  (before 0.29): the app build cannot take coins at all
 *   HostFailure  — the host's answer was lost; it may well have taken the
 *                  registration, so it is not a refusal
 */
test.skip(({ hostRuntime }) => !speaksTruApi(hostRuntime), "TrUAPI CallErrors");

const UNSUPPORTED_CLAIM = "This Polkadot app build can't take coin payments. Update the app.";
const UNSUPPORTED_WARNING =
  "This Polkadot app build can't take coin payments on the TrUAPI runtime. Update the app, or turn off “TrUAPI runtime (products)” in the Debug menu and restart it.";
const LOST_CONNECTION = "Lost the connection to the Polkadot app. Open it, then retry.";

const warning = (frame: FrameLocator) => frame.locator('[data-testid="terminal-connectivity-warning"]');

async function expectClaimError(frame: FrameLocator, copy: string) {
  await expect(frame.locator('[data-testid="waiting-text"]')).toHaveText("Claim didn't finish");
  await expect(frame.locator('[data-testid="coins-claim-error"]')).toHaveText(copy);
  // The customer has paid: the QR must not come back.
  await expect(frame.locator('[data-testid="qr-code"]')).not.toHaveAttribute("data-qr-value", /.*/);
}

test.describe("coins claim — TrUAPI call errors", () => {
  test("Unsupported: the merchant is told to update, and no further QR goes out this launch", async ({ host, hostRuntime }) => {
    // A browser host has no payments at all: no update would help there.
    const web = hostRuntime === "truapi-web";
    // A core that cannot decode the V2 top-up answers every one the same way.
    await host.queueTopUpAnswer({ callError: "Unsupported" }, 10);
    const frame = await bootTerminal(host);
    const { req, topUp } = await chargeAndPay(host, frame, "12.50");
    expect(topUp).toMatchObject({ answer: "Unsupported", idHex: topUpIdHex(req.id, 1) });

    await expectClaimError(frame, web ? WEB_HOST_NO_PAYMENTS : UNSUPPORTED_CLAIM);
    // Nothing was registered, so there is nothing to follow and nothing sold.
    expect(host.all("topUpStatusSubscribe")).toHaveLength(0);
    expect((await storedSales(host)).find((s) => s.saleId === req.id)).toBeUndefined();

    // Back to the keypad: the next Charge is refused before any QR, without
    // even asking the balance (which this core would happily answer).
    await frame.locator('[data-testid="btn-cancel-transaction"]').click();
    await frame.locator('[data-testid="btn-cancel-modal-confirm"]').click();
    await expect(frame.locator('[data-testid="terminal-header"]')).toBeVisible();
    const since = host.mark();
    await enterAmount(frame, "2.00");
    await frame.locator('[data-testid="btn-charge"]').click();
    await expect(warning(frame)).toHaveText(web ? WEB_HOST_NO_PAYMENTS : UNSUPPORTED_WARNING, { timeout: 5_000 });
    await expect(frame.locator('[data-testid="btn-charge"]')).toBeVisible();
    await expect(frame.locator('[data-testid="qr-code"]')).toHaveCount(0);
    expect(host.events.slice(since).some((e) => e.type === "statementSubscribe" || e.type === "topUp")).toBe(false);

    // A restart (an updated app) starts clean: the pre-flight asks the host again.
    const restart = host.mark();
    await host.restartProduct("/terminal");
    await host.next("productLoad", undefined, { since: restart, timeout: 60_000 });
    await host.next("balanceSubscribe", undefined, { since: restart, timeout: 60_000 });
    await expect(frame.locator('[data-testid="terminal-header"]')).toBeVisible();
    await expect(warning(frame)).toHaveCount(0);
  });

  test("HostFailure: not a refusal — Retry finds the registration the host took and completes the sale", async ({ host }) => {
    await host.queueTopUpAnswer({ callError: "HostFailure", reason: "test: answer lost" });
    const frame = await bootTerminal(host);
    const { req, topUp } = await chargeAndPay(host, frame, "7.70");
    const id1 = topUpIdHex(req.id, 1);
    expect(topUp).toMatchObject({ answer: "HostFailure", idHex: id1 });
    // The host did register it.
    expect((await host.getTopUps()).map((t) => t.idHex)).toContain(id1);

    await expectClaimError(frame, LOST_CONNECTION);
    await expect(frame.locator('[data-testid="coins-claim-error"]')).not.toContainText("answer lost");

    // Retry registers attempt 2; those coins are still busy under attempt 1,
    // so the terminal follows attempt 1 and the sale completes on it.
    const since = host.mark();
    await frame.locator('[data-testid="btn-retry-claim"]').click();
    const retry = await host.waitForTopUp({ since });
    expect(retry).toMatchObject({ answer: "SourceBusy", idHex: topUpIdHex(req.id, 2) });
    await host.next("topUpStatusSubscribe", (e) => e.idHex === id1, { since });
    await expect(frame.locator('[data-testid="payment-completed"]')).toHaveText("Payment received");
    const sale = await waitForSale(host, req.id);
    expect(sale.topUpId).toBe(id1.slice(2));
  });
});

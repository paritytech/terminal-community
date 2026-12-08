import { test, expect } from "../host/fixture";
import { bootTerminal, charge, topicHex, topUpIdHex, waitForSale } from "../host/flows";

/**
 * The TrUAPI link dropping under the product (a Polkadot app whose core
 * restarted): every stream the host served ends with a ConnectionResetError
 * on the product's side and nothing more from the host. The product must
 * reopen what it still needs (lib/host/resubscribe.ts followAcrossInterrupts,
 * claim.ts re-subscribe), or the screen goes stale and a paid sale hangs.
 */
test.skip(({ hostRuntime }) => hostRuntime !== "truapi", "TrUAPI connection resets");

test.describe("TrUAPI connection reset", () => {
  test("the host theme still reaches the product after a reset", async ({ host }) => {
    const frame = await bootTerminal(host);
    const html = frame.locator("html");
    await expect(html).toHaveAttribute("data-theme", "berlin-day");
    await host.resetConnection();
    await host.setTheme("dark");
    await expect(html).toHaveAttribute("data-theme", "berlin-night", { timeout: 15_000 });
  });

  test("a reset while the QR is up: the cheque paid after it still completes the sale", async ({ host }) => {
    const frame = await bootTerminal(host);
    const req = await charge(host, frame, "4.20");
    const since = host.mark();
    await host.resetConnection();
    // The terminal listens on the sale's topic again…
    await host.next("statementSubscribe", (e) => e.topics.includes(topicHex(req.id)), { since, timeout: 15_000 });
    // …so the customer's cheque, sent after the reset, is heard and claimed.
    await host.pay({ req });
    const topUp = await host.waitForTopUp({ since });
    expect(topUp.answer).toBe("accept");
    await expect(frame.locator('[data-testid="payment-completed"]')).toHaveText("Payment received");
    await waitForSale(host, req.id);
  });

  test.describe("mid-claim", () => {
    test.use({ hostOptions: { topUpScript: "manual" } });

    test("a reset mid-claim: the terminal follows the same registration again and completes", async ({ host }) => {
      const frame = await bootTerminal(host);
      const req = await charge(host, frame, "9.90");
      await host.pay({ req });
      const id1 = topUpIdHex(req.id, 1);
      await host.next("topUpStatusSubscribe", (e) => e.idHex === id1);
      await host.emitTopUpStatus(id1, { tag: "Detecting" });
      await expect(frame.locator('[data-testid="coins-claiming"]')).toContainText("Waiting for the coins to reach the chain");

      const since = host.mark();
      await host.resetConnection();
      // Back on the same registration: the host answers AlreadyExists to the
      // same id, and the status is followed again.
      await host.next("topUpStatusSubscribe", (e) => e.idHex === id1, { since, timeout: 30_000 });
      await host.emitTopUpStatus(id1, { tag: "Claimed", finalized: true });
      await expect(frame.locator('[data-testid="payment-completed"]')).toHaveText("Payment received");
      const sale = await waitForSale(host, req.id);
      expect(sale.topUpId).toBe(id1.slice(2));
      // No second registration under a new id: the coins were never at risk.
      expect(new Set(host.all("topUp").map((e) => e.record.idHex))).toEqual(new Set([id1]));
    });
  });
});

# E2E tests

```bash
npm run test:e2e                         # whole suite (starts next dev on :5199 if none is running)
npx playwright test e2e/payments         # one folder
npx playwright test e2e/payments/coins-happy.spec.ts --headed
npx playwright test --project=truapi      # one host wire (codec1 | truapi | truapi-web)
```

## The test host

The Terminal runs inside a Polkadot host app, so every spec runs it inside our own
test host (`e2e/host/`), built on `@novasamatech/host-container` 0.12.0 — the same
container the phones' release builds run. It plays both the phone and the customer:

- **phone:** account, theme, host storage, entropy, permissions, preimages, the
  statement store, balance, `paymentTopUp` and its status subscription;
- **customer:** `e2e/host/payer.ts` reads the cheque request from the QR
  (`data-qr-value`, or decoded from the image with zxing) and sends an encrypted
  cheque, exactly as the customer's app does. `tests/e2e-payer.test.ts` keeps it in
  lock-step with the app's decrypt side.

No chain is served and the app opens no connection of its own, so the run is
hermetic and tests run in parallel.

### Three wires, one host

Every spec runs three times, once per Playwright project:

- **`codec1`**: the product talks to `@novasamatech/host-container` 0.12 over
  postMessage, as on the release phones and Desktop.
- **`truapi`**: the product finds an injected `__HOST_API_TRANSPORT__`, as the Rust
  core hosts publish it, and its own `@parity/product-sdk-host` client speaks TrUAPI
  frames to `e2e/host/truapi-server.ts`. That server decodes them with the codecs of
  `@parity/truapi` itself (`e2e/host/truapi-wire.gen.ts`), so a wire change in a new
  release shows up here.
- **`truapi-web`**: TrUAPI as a web host serves it — dot.li, through
  `@parity/truapi-host` `createIframeHost`. Nothing is injected: the product asks
  its parent with `truapi-ready` and is handed a MessagePort in `truapi-init`
  (lib/host/detect.ts). The host also runs the product under an id that is not the
  frame's own host (`terminal.paseo`, as dot.li does for `terminal.app.paseo.li`),
  so a product that asked for its account under `location.host` gets nothing.

All wires are served by the same handlers' state in `e2e/host/page.ts`, so specs
and `T3Host` do not know which one they run on. After bumping `@parity/truapi`,
regenerate the wire table with `node scripts/gen-truapi-wire-table.mjs`
(`tests/truapi-wire-table.test.ts` fails until you do).

On the TrUAPI projects a test also fails if the product called a method the test
host does not serve, or sent a frame it could not read — otherwise the spec would
quietly be testing the product's fallback. Specs about the TrUAPI wire alone skip
the other projects with `test.skip(({ hostRuntime }) => hostRuntime !== "truapi")`
(or `!speaksTruApi(hostRuntime)` from `e2e/host/protocol.ts` for anything both
TrUAPI projects serve)
and can use:

- `host.queueTopUpAnswer({ callError: "Unsupported" })` /
  `{ callError: "HostFailure", reason }`: CallErrors codec 1 has no word for;
- `host.resetConnection()`: the host drops the link, as when the app's core restarts.

## Writing a spec

```ts
import { test, expect } from "../host/fixture";
import { bootTerminal, chargeAndPay, waitForSale } from "../host/flows";

test.use({ hostOptions: { topUpScript: "manual" } }); // modes apply before the app loads

test("a coins sale", async ({ host }) => {
  const frame = await bootTerminal(host);
  const { req, topUp } = await chargeAndPay(host, frame, "12.50");
  await host.emitTopUpStatus(topUp.idHex, { tag: "Claimed", finalized: false });
  await expect(frame.locator('[data-testid="payment-completed"]')).toBeVisible();
  await waitForSale(host, req.id);
});
```

- `hostOptions` (see `HostConfig` in `e2e/host/protocol.ts`): `balanceMode`,
  `accountGetMode`, `entropyMode`, `storageMode`, `storage` seeds, `topUpScript`,
  `theme`, `initialPath`, `legacyAccounts`.
- `host` (`T3Host` in `e2e/host/fixture.ts`) drives the host at run time and records
  every host call as an event: `host.next(type, where, { since })`, `host.all(type)`,
  `host.mark()`. Assert both the screen and what the app asked of the host.
- `host.restartProduct(path)` reloads the app while the host keeps its state, like an
  app restart on a phone.
- Known app bugs are pinned with `test.fail()` and a comment naming the bug: the test
  asserts the correct behaviour and starts failing the day the bug is fixed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which product id the terminal asks its own account under. A TrUAPI core
 * derives the product's accounts only under the id it runs the frame under:
 * on dot.li the frame loads from `terminal.app.paseo.li`, which is not a
 * product id at all, while the core knows the product as `terminal.paseo`.
 */

const port = {
  codec: 2 as 1 | 2,
  productId: vi.fn<() => Promise<string | null>>(),
  getProductAccount: vi.fn(async (identifier: string, derivationIndex: number) => ({
    publicKey: new Uint8Array(32).fill(7),
    dotNsIdentifier: identifier,
    derivationIndex,
  })),
  getProductAccountSigner: vi.fn(() => ({}) as never),
  requestLogin: vi.fn(async () => "connected" as const),
  getLegacyAccounts: vi.fn(async () => []),
  getLegacyAccountSigner: vi.fn(() => null),
  subscribeConnectionStatus: vi.fn(() => () => {}),
};

vi.mock("@/lib/host/connection", () => ({ getAccountsPort: async () => port }));

const g = globalThis as { window?: unknown };
const original = g.window;

beforeEach(() => {
  vi.clearAllMocks();
  g.window = { location: { host: "terminal.app.paseo.li" } };
});
afterEach(() => {
  if (original === undefined) delete g.window;
  else g.window = original;
});

describe("getHostAccounts", () => {
  it("asks under the id the host runs the product under", async () => {
    port.productId.mockResolvedValue("terminal.paseo");
    const { getHostAccounts } = await import("@/lib/host/accounts");
    const [account] = await getHostAccounts();
    expect(port.getProductAccount).toHaveBeenCalledWith("terminal.paseo", 0);
    expect(account.publicKey).toEqual(new Uint8Array(32).fill(7));
  });

  it("falls back to the frame's host where the host cannot say (codec 1, older cores)", async () => {
    port.productId.mockResolvedValue(null);
    const { getHostAccounts } = await import("@/lib/host/accounts");
    await getHostAccounts();
    expect(port.getProductAccount).toHaveBeenCalledWith("terminal.app.paseo.li", 0);
  });

  it("falls back to the frame's host when asking fails", async () => {
    port.productId.mockRejectedValue(new Error("boom"));
    const { getHostAccounts } = await import("@/lib/host/accounts");
    await getHostAccounts();
    expect(port.getProductAccount).toHaveBeenCalledWith("terminal.app.paseo.li", 0);
  });
});

describe("sign-in", () => {
  it("is offered on TrUAPI hosts only", async () => {
    const { canRequestHostLogin } = await import("@/lib/host/accounts");
    port.codec = 2;
    expect(await canRequestHostLogin()).toBe(true);
    port.codec = 1;
    expect(await canRequestHostLogin()).toBe(false);
    port.codec = 2;
  });

  it("passes the host's answer through", async () => {
    const { requestHostLogin } = await import("@/lib/host/accounts");
    port.requestLogin.mockResolvedValueOnce("rejected" as never);
    expect(await requestHostLogin()).toBe("rejected");
  });
});

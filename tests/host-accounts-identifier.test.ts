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
  requestLogin: vi.fn(async () => "connected" as string),
  getLegacyAccounts: vi.fn(async () => []),
  getLegacyAccountSigner: vi.fn(() => null),
  subscribeConnectionStatus: vi.fn((_onStatus: (connected: boolean) => void) => () => {}),
};

vi.mock("@/lib/host/connection", () => ({ getAccountsPort: async () => port }));
const webHost = { value: false };
vi.mock("@/lib/host/detect", () => ({ onTruApiWebHost: () => webHost.value }));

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
  it("is offered only on a browser host, which opens one (a phone's core never does)", async () => {
    const { canRequestHostLogin } = await import("@/lib/host/accounts");
    webHost.value = true;
    expect(canRequestHostLogin()).toBe(true);
    webHost.value = false;
    expect(canRequestHostLogin()).toBe(false);
  });

  it("passes the host's answer through", async () => {
    const { requestHostLogin } = await import("@/lib/host/accounts");
    port.requestLogin.mockResolvedValueOnce("already-connected" as never);
    expect(await requestHostLogin()).toBe("already-connected");
  });
});

describe("getHostAccounts", () => {
  it("asks the host once for callers that ask at the same time", async () => {
    port.productId.mockResolvedValue("terminal.paseo");
    const { getHostAccounts } = await import("@/lib/host/accounts");
    const [a, b] = await Promise.all([getHostAccounts(), getHostAccounts()]);
    expect(a).toBe(b);
    expect(port.getProductAccount).toHaveBeenCalledTimes(1);
    await getHostAccounts();
    expect(port.getProductAccount).toHaveBeenCalledTimes(2);
  });
});

describe("subscribeHostAccounts", () => {
  const statusOf = () => {
    const calls = port.subscribeConnectionStatus.mock.calls as unknown as Array<[(c: boolean) => void]>;
    return calls[calls.length - 1][0];
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("does not ask again on the status a core reports at subscribe time (a declined confirmation stays declined)", async () => {
    port.productId.mockResolvedValue("terminal.paseo");
    const { subscribeHostAccounts } = await import("@/lib/host/accounts");
    const seen: number[] = [];
    subscribeHostAccounts((accounts) => seen.push(accounts.length));
    await flush();
    statusOf()(true);
    statusOf()(true);
    await flush();
    expect(port.getProductAccount).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it("asks again on a sign-in, and reports none on a sign-out", async () => {
    port.productId.mockResolvedValue("terminal.paseo");
    const { subscribeHostAccounts } = await import("@/lib/host/accounts");
    const seen: number[] = [];
    subscribeHostAccounts((accounts) => seen.push(accounts.length));
    await flush();
    // Signed out at subscribe time: reported, nothing asked.
    statusOf()(false);
    await flush();
    expect(seen).toEqual([0]);
    expect(port.getProductAccount).not.toHaveBeenCalled();
    // Signs in: asked once.
    statusOf()(true);
    await flush();
    await flush();
    expect(port.getProductAccount).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([0, 1]);
    // Signs out again.
    statusOf()(false);
    await flush();
    expect(seen).toEqual([0, 1, 0]);
  });
});

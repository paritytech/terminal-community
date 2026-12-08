import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Which host build a launch runs in (lib/host/identity.ts): asked once on
 * TrUAPI, never on codec 1, and never in the way of the connection.
 */

const detect = vi.hoisted(() => ({
  isInHost: vi.fn(() => true),
  awaitHostRuntime: vi.fn(async () => "truapi" as "truapi" | "native"),
  detectHostEnvironment: vi.fn(() => "desktop-webview"),
  truApiChannel: vi.fn(() => "transport" as "transport" | "client" | "localhost" | null),
}));
vi.mock("@/lib/host/detect", () => detect);

const sdk = vi.hoisted(() => ({ getTruApi: vi.fn() }));
// A spy: loading the TrUAPI client on a codec-1 launch would let it take the
// legacy wrapper's replies (see lib/host/connection.ts).
const loadHostSdk = vi.hoisted(() => vi.fn(async () => sdk));
vi.mock("@/lib/host/sdk", () => ({ loadHostSdk }));

const header = vi.hoisted(() => ({ setLogHeader: vi.fn() }));
vi.mock("@/lib/debug/log-capture", () => header);

/** A neverthrow-like ResultAsync with only `.match`, which is all the module uses. */
function result<T, E>(outcome: { ok: T } | { err: E } | { never: true } | { throws: unknown }) {
  return {
    match: <R>(ok: (v: T) => R, err: (e: E) => R): Promise<R> => {
      if ("ok" in outcome) return Promise.resolve(ok(outcome.ok));
      if ("err" in outcome) return Promise.resolve(err(outcome.err));
      if ("throws" in outcome) return Promise.reject(outcome.throws);
      return new Promise<R>(() => {});
    },
  };
}

function hostWith(info: ReturnType<typeof result>) {
  const call = vi.fn<(opts?: { signal?: AbortSignal }) => typeof info>(() => info);
  sdk.getTruApi.mockResolvedValue({ system: { info: call } });
  return call;
}

async function load() {
  const m = await import("@/lib/host/identity");
  m.resetHostIdentity();
  return m;
}

beforeEach(() => {
  vi.clearAllMocks();
  detect.isInHost.mockReturnValue(true);
  detect.awaitHostRuntime.mockResolvedValue("truapi");
  detect.truApiChannel.mockReturnValue("transport");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("host identity", () => {
  it("names a TrUAPI host, its build and its core", async () => {
    hostWith(result({ ok: { platform: "Android", name: "Polkadot Mobile", version: "1.4.0", truapiVersion: "0.32.0" } }));
    const { getHostIdentity, describeHostIdentity } = await load();
    const identity = await getHostIdentity();
    expect(identity).toEqual({
      wire: "truapi",
      env: "desktop-webview",
      channel: "transport",
      platform: "Android",
      name: "Polkadot Mobile",
      version: "1.4.0",
      truapiVersion: "0.32.0",
    });
    expect(describeHostIdentity(identity)).toBe(
      'wire=truapi env=desktop-webview platform=Android name="Polkadot Mobile" version=1.4.0 truapi=0.32.0 channel=transport',
    );
  });

  it("asks once per launch", async () => {
    const call = hostWith(result({ ok: { platform: "Ios", name: "x", version: "1", truapiVersion: "0.33.0" } }));
    const { getHostIdentity } = await load();
    await Promise.all([getHostIdentity(), getHostIdentity()]);
    await getHostIdentity();
    expect(call).toHaveBeenCalledTimes(1);
    expect(loadHostSdk).toHaveBeenCalledTimes(1);
  });

  it("notes a core that does not know the call", async () => {
    hostWith(result({ err: { tag: "Unsupported" } }));
    const { getHostIdentity, describeHostIdentity } = await load();
    const identity = await getHostIdentity();
    expect(identity.infoError).toBe("unsupported");
    expect(describeHostIdentity(identity)).toBe("wire=truapi env=desktop-webview truapi=unknown channel=transport info=unsupported");
  });

  it("dates a core whose answer the client cannot decode, without throwing", async () => {
    hostWith(result({ throws: new RangeError("Offset is outside the bounds of the DataView") }));
    const { getHostIdentity } = await load();
    expect((await getHostIdentity()).infoError).toBe("core older than truapi 0.27");
  });

  it("notes any other failure", async () => {
    hostWith(result({ throws: new Error("bridge closed") }));
    const { getHostIdentity } = await load();
    expect((await getHostIdentity()).infoError).toBe("failed: bridge closed");
  });

  it("gives up after three seconds on a host that never answers, and cancels the call", async () => {
    vi.useFakeTimers();
    const call = hostWith(result({ never: true }));
    const { getHostIdentity } = await load();
    const pending = getHostIdentity();
    await vi.advanceTimersByTimeAsync(3000);
    expect((await pending).infoError).toBe("timeout");
    expect(call.mock.calls[0][0]?.signal?.aborted).toBe(true);
  });

  it("does not ask a codec-1 host", async () => {
    detect.awaitHostRuntime.mockResolvedValue("native");
    const { getHostIdentity, describeHostIdentity } = await load();
    const identity = await getHostIdentity();
    expect(loadHostSdk).not.toHaveBeenCalled();
    expect(describeHostIdentity(identity)).toBe("wire=codec1 env=desktop-webview info=not asked on codec 1");
  });

  it("asks nothing outside a host", async () => {
    detect.isInHost.mockReturnValue(false);
    detect.detectHostEnvironment.mockReturnValueOnce("standalone");
    const { getHostIdentity } = await load();
    expect(await getHostIdentity()).toEqual({ wire: "none", env: "standalone" });
    expect(detect.awaitHostRuntime).not.toHaveBeenCalled();
    expect(loadHostSdk).not.toHaveBeenCalled();
  });

  it("logs one line and puts it in the export header", async () => {
    hostWith(result({ ok: { platform: "Android", name: "P", version: "2", truapiVersion: "0.33.0" } }));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { logHostIdentity } = await load();
      await logHostIdentity();
      const line = 'wire=truapi env=desktop-webview platform=Android name="P" version=2 truapi=0.33.0 channel=transport';
      expect(header.setLogHeader).toHaveBeenLastCalledWith("host", line);
      expect(info).toHaveBeenCalledWith(`[Host] identity ${line}`);
    } finally {
      info.mockRestore();
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitHostRuntime,
  detectHostEnvironment,
  IFRAME_PROBE_MS,
  isInHost,
  isTrustedHostOrigin,
  isTruApiRuntime,
  onTruApi,
  resetHostRuntime,
  truApiChannel,
} from "@/lib/host/detect";

/**
 * The terminal carries two host clients for two incompatible wire codecs and
 * must pick exactly one per launch. `awaitHostRuntime()` makes that choice
 * once, waiting for a bootstrap that lands late, and every host module
 * follows it through `onTruApi()`.
 */

type Win = Record<string, unknown>;

const g = globalThis as { window?: unknown };
const original = g.window;

/** A stand-in window inside a host: an iframe-less webview with the mark. */
function hostWindow(extra: Win = {}): Win {
  const listeners: Record<string, () => void> = {};
  const win: Win = {
    __HOST_WEBVIEW_MARK__: true,
    __HOST_API_PORT__: {},
    addEventListener: (name: string, fn: () => void) => {
      listeners[name] = fn;
    },
    removeEventListener: () => {},
    __fire: (name: string) => listeners[name]?.(),
    ...extra,
  };
  win.top = win;
  return win;
}

beforeEach(() => resetHostRuntime());
afterEach(() => {
  vi.useRealTimers();
  if (original === undefined) delete g.window;
  else g.window = original;
});

describe("awaitHostRuntime", () => {
  it("calls it TrUAPI on the strength of the published client alone", async () => {
    g.window = hostWindow({ __HOST_API_CLIENT__: { client: {} }, __truapi_localhost: undefined });
    expect(isTruApiRuntime()).toBe(true);
    expect(await awaitHostRuntime()).toBe("truapi");
    expect(await onTruApi()).toBe(true);
  });

  it("calls it TrUAPI on a core that injects only the frame transport (trinity #2193 on)", async () => {
    // What the container leaves on `window` since #2193: the mark, the
    // transport and the legacy port; `__truapi_localhost` already consumed.
    g.window = hostWindow({ __HOST_API_TRANSPORT__: { postMessage() {}, subscribe() {} } });
    expect(isTruApiRuntime()).toBe(true);
    expect(await awaitHostRuntime()).toBe("truapi");
    expect(await onTruApi()).toBe(true);
  });

  it("waits for a frame transport that lands late", async () => {
    vi.useFakeTimers();
    const win = hostWindow();
    g.window = win;
    const decided = awaitHostRuntime();
    await vi.advanceTimersByTimeAsync(500);
    win.__HOST_API_TRANSPORT__ = { postMessage() {}, subscribe() {} };
    await vi.advanceTimersByTimeAsync(100);
    expect(await decided).toBe("truapi");
  });

  it("recognises the native container at once", async () => {
    g.window = hostWindow({ __container_callback__: () => {} });
    expect(await awaitHostRuntime()).toBe("native");
    expect(await onTruApi()).toBe(false);
  });

  it("waits for a TrUAPI bootstrap that lands late, and every caller gets the same answer", async () => {
    vi.useFakeTimers();
    const win = hostWindow();
    g.window = win;
    const first = awaitHostRuntime();
    const second = onTruApi();
    // Android registers the bootstrap after the page's own scripts…
    win.__HOST_API_CLIENT__ = { client: {} };
    (win.__fire as (n: string) => void)("truapi-native-ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(await first).toBe("truapi");
    expect(await second).toBe(true);
    // …and the decision sticks for the rest of the launch.
    delete win.__HOST_API_CLIENT__;
    expect(await awaitHostRuntime()).toBe("truapi");
  });

  it("falls back to the native container when neither runtime identifies itself", async () => {
    vi.useFakeTimers();
    g.window = hostWindow();
    const decided = awaitHostRuntime();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await decided).toBe("native");
  });

  describe("inside an iframe, where no marker can arrive", () => {
    /** A framed window whose parent records what it is sent. */
    function framedWindow(opts: { ancestorOrigin?: string } = {}) {
      const listeners = new Set<(e: unknown) => void>();
      const posted: Array<{ data: unknown; origin: string }> = [];
      const parent = { postMessage: (data: unknown, origin: string) => posted.push({ data, origin }) };
      const frame: Win = {
        parent,
        top: parent,
        location: { ancestorOrigins: opts.ancestorOrigin ? [opts.ancestorOrigin] : [] },
        addEventListener: (name: string, fn: (e: unknown) => void) => {
          if (name === "message") listeners.add(fn);
        },
        removeEventListener: (name: string, fn: (e: unknown) => void) => {
          if (name === "message") listeners.delete(fn);
        },
      };
      const deliver = (event: { source: unknown; origin: string; data: unknown; ports?: unknown[] }) =>
        [...listeners].forEach((fn) => fn({ ports: [], ...event }));
      return { frame, parent, posted, deliver, listeners };
    }

    it("asks the parent whether it speaks TrUAPI, and takes the port a web host hands back", async () => {
      vi.useFakeTimers();
      const { frame, parent, posted, deliver, listeners } = framedWindow({ ancestorOrigin: "https://terminal.paseo.li" });
      g.window = frame;
      expect(isInHost()).toBe(true);
      const decided = awaitHostRuntime();
      // `truapi-ready`, addressed to the framing origin.
      expect(posted[0]).toEqual({ data: { type: "truapi-ready" }, origin: "https://terminal.paseo.li" });

      const port = { postMessage() {} };
      deliver({ source: parent, origin: "https://terminal.paseo.li", data: { type: "truapi-init" }, ports: [port] });
      expect(await decided).toBe("truapi");
      // Left where the SDK's iframe provider adopts it, so it asks no second time.
      expect(frame.__HOST_API_PORT__).toBe(port);
      expect(truApiChannel()).toBe("iframe");
      expect(listeners.size).toBe(0);
      // No more asking once answered.
      const asked = posted.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(posted.length).toBe(asked);
    });

    it("ignores answers from anyone but the framing host", async () => {
      vi.useFakeTimers();
      const { frame, parent, deliver } = framedWindow({ ancestorOrigin: "https://terminal.paseo.li" });
      g.window = frame;
      let decided: string | null = null;
      void awaitHostRuntime().then((r) => (decided = r));
      // Another window, the wrong origin, no port, another message.
      deliver({ source: {}, origin: "https://terminal.paseo.li", data: { type: "truapi-init" }, ports: [{}] });
      deliver({ source: parent, origin: "https://evil.example", data: { type: "truapi-init" }, ports: [{}] });
      deliver({ source: parent, origin: "https://terminal.paseo.li", data: { type: "truapi-init" }, ports: [] });
      deliver({ source: parent, origin: "https://terminal.paseo.li", data: new Uint8Array([1]), ports: [] });
      await vi.advanceTimersByTimeAsync(IFRAME_PROBE_MS - 1);
      expect(decided).toBeNull();
      expect(frame.__HOST_API_PORT__).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(decided).toBe("native");
    });

    it("does not ask, or take a port from, a site that frames it but is not a known host", async () => {
      vi.useFakeTimers();
      const { frame, parent, posted, deliver } = framedWindow({ ancestorOrigin: "https://evil.example" });
      g.window = frame;
      const decided = awaitHostRuntime();
      // The framing site answers as a web host would; it is not one we know.
      deliver({ source: parent, origin: "https://evil.example", data: { type: "truapi-init" }, ports: [{}] });
      expect(await decided).toBe("native");
      expect(posted).toEqual([]);
      expect(frame.__HOST_API_PORT__).toBeUndefined();
    });

    it("without ancestorOrigins (Firefox), takes a port only from a known host", async () => {
      vi.useFakeTimers();
      const { frame, parent, posted, deliver } = framedWindow();
      g.window = frame;
      let decided: string | null = null;
      void awaitHostRuntime().then((r) => (decided = r));
      expect(posted[0]).toEqual({ data: { type: "truapi-ready" }, origin: "*" });
      deliver({ source: parent, origin: "https://evil.example", data: { type: "truapi-init" }, ports: [{}] });
      deliver({ source: parent, origin: "https://dot.li.evil.example", data: { type: "truapi-init" }, ports: [{}] });
      deliver({ source: parent, origin: "http://dot.li", data: { type: "truapi-init" }, ports: [{}] });
      await vi.advanceTimersByTimeAsync(0);
      expect(decided).toBeNull();
      expect(frame.__HOST_API_PORT__).toBeUndefined();
      const port = { postMessage() {} };
      deliver({ source: parent, origin: "https://dot.li", data: { type: "truapi-init" }, ports: [port] });
      await vi.advanceTimersByTimeAsync(0);
      expect(decided).toBe("truapi");
      expect(frame.__HOST_API_PORT__).toBe(port);
    });

    it("knows the dot.li hosts and a local host, and nothing that only looks like them", () => {
      for (const ok of ["https://dot.li", "https://app.dot.li", "https://paseo.li", "https://terminal.app.paseo.li", "http://127.0.0.1:5199", "http://localhost:3000"]) {
        expect(isTrustedHostOrigin(ok), ok).toBe(true);
      }
      for (const bad of ["https://evil.example", "https://dot.li.evil.example", "https://evildot.li", "http://dot.li", "null", "", undefined, "not a url"]) {
        expect(isTrustedHostOrigin(bad), String(bad)).toBe(false);
      }
    });

    it("settles on codec 1 when the framing host never answers (a codec-1 container ignores the question)", async () => {
      vi.useFakeTimers();
      const { frame, posted, listeners } = framedWindow();
      g.window = frame;
      let decided: string | null = null;
      void awaitHostRuntime().then((r) => (decided = r));
      await vi.advanceTimersByTimeAsync(IFRAME_PROBE_MS);
      expect(decided).toBe("native");
      // Without a known ancestor origin it addresses any; it kept asking until the deadline.
      expect(posted[0].origin).toBe("*");
      expect(posted.length).toBeGreaterThan(10);
      expect(listeners.size).toBe(0);
      expect(truApiChannel()).toBeNull();
    });

    it("answers native at once when the parent cannot be messaged", async () => {
      const frame: Win = { addEventListener: () => {}, removeEventListener: () => {} };
      frame.top = {};
      g.window = frame;
      expect(isInHost()).toBe(true);
      expect(await awaitHostRuntime()).toBe("native");
    });
  });

  it("is never TrUAPI outside a host", async () => {
    const tab: Win = {};
    tab.top = tab;
    g.window = tab;
    expect(isInHost()).toBe(false);
    expect(await onTruApi()).toBe(false);
  });
});

describe("detectHostEnvironment", () => {
  it("tells a webview from a plain browser tab", () => {
    g.window = hostWindow({ __HOST_API_CLIENT__: { client: {} } });
    expect(isInHost()).toBe(true);
    expect(detectHostEnvironment()).toBe("desktop-webview");

    const tab: Win = {};
    tab.top = tab;
    g.window = tab;
    expect(detectHostEnvironment()).toBe("standalone");
  });
});

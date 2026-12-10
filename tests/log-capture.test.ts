import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The log's diagnostic tail outlives the session (lib/debug/log-capture.ts):
 * a merchant who closes the app on a hung claim still has its story to send.
 *
 * Each "session" here is a fresh module graph on a fresh window, sharing only
 * the frame's localStorage, as a relaunch would.
 */

const KEY = "t3rminal:log-tail:v1";

class MemoryStorage {
  readonly map = new Map<string, string>();
  failWrites = false;
  writes = 0;
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.writes++;
    if (this.failWrites) throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

type Listener = () => void;

async function session(storage: MemoryStorage | null) {
  vi.resetModules();
  const listeners = new Map<string, Listener[]>();
  const upstream = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const console = { ...upstream };
  const doc = {
    visibilityState: "visible" as "visible" | "hidden",
    addEventListener: (type: string, fn: Listener) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", {
    console,
    localStorage: storage ?? undefined,
    addEventListener: (type: string, fn: Listener) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
  });
  const capture = await import("@/lib/debug/log-capture");
  const scrub = await import("@/lib/telemetry/scrub");
  capture.installLogCapture();
  return {
    capture,
    scrub,
    console,
    upstream,
    doc,
    fire: (type: string) => listeners.get(type)?.forEach((fn) => fn()),
  };
}

function stored(storage: MemoryStorage): Array<{ level: string; text: string; s: string }> {
  const raw = storage.getItem(KEY);
  return raw ? (JSON.parse(raw) as { entries: Array<{ level: string; text: string; s: string }> }).entries : [];
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the kept log tail", () => {
  it("keeps warnings, errors and the payment trace, not debug or chatter, and writes them in a batch", async () => {
    const storage = new MemoryStorage();
    const { console } = await session(storage);
    console.warn("[warning] coins claim stalled waiting for coins");
    console.error("[error] boom");
    console.log("[coinage]   status: detecting");
    console.info("[payment.coinage] host_topup success in 812ms");
    console.info("[Host] identity wire=truapi env=desktop-webview");
    console.log("[Bulletin] fetched index");
    console.log("plain chatter");
    console.debug("[coinage] debug detail");
    expect(storage.writes).toBe(0);
    vi.advanceTimersByTime(2000);
    expect(storage.writes).toBe(1);
    const texts = stored(storage).map((e) => e.text);
    expect(texts).toEqual([
      expect.stringMatching(/^\[session\] start /),
      "[warning] coins claim stalled waiting for coins",
      "[error] boom",
      "[coinage]   status: detecting",
      "[payment.coinage] host_topup success in 812ms",
      "[Host] identity wire=truapi env=desktop-webview",
    ]);
  });

  it("writes within five seconds even while lines keep coming", async () => {
    const storage = new MemoryStorage();
    const { console } = await session(storage);
    for (let i = 0; i < 10; i++) {
      console.log(`[coinage] line ${i}`);
      vi.advanceTimersByTime(600);
    }
    expect(storage.writes).toBeGreaterThanOrEqual(1);
    expect(stored(storage).some((e) => e.text === "[coinage] line 7")).toBe(true);
  });

  it("writes at once when the app is hidden or the page goes away", async () => {
    const storage = new MemoryStorage();
    const { console, fire, doc } = await session(storage);
    console.warn("[warning] about to be backgrounded");
    fire("visibilitychange"); // still visible: wait for the batch
    expect(storage.writes).toBe(0);
    doc.visibilityState = "hidden";
    fire("visibilitychange");
    expect(stored(storage).at(-1)?.text).toBe("[warning] about to be backgrounded");
    console.warn("[warning] about to be killed");
    fire("pagehide");
    expect(stored(storage).at(-1)?.text).toBe("[warning] about to be killed");
  });

  it("keeps a line said again and again once per ten minutes, so it cannot push out an earlier claim", async () => {
    const storage = new MemoryStorage();
    const first = await session(storage);
    first.console.warn("[warning] coins claim stalled waiting for coins");
    first.fire("pagehide");

    const second = await session(storage);
    const writes = storage.writes;
    // The terminal page's probe, every 15 s for three hours.
    for (let i = 0; i < 720; i++) {
      second.console.log("[host-reachability] the host withholds the balance — payments stay on");
      vi.advanceTimersByTime(15_000);
    }
    const probes = stored(storage).filter((e) => e.text.startsWith("[host-reachability]"));
    expect(probes).toHaveLength(18);
    expect(storage.writes - writes).toBe(18);
    expect(stored(storage).map((e) => e.text)).toContain("[warning] coins claim stalled waiting for coins");
    // Every one of them is still in this session's own log.
    expect(second.capture.getCapturedLogs().filter((e) => e.text.startsWith("[host-reachability]"))).toHaveLength(720);
  });

  it("does not erase the lines another live session wrote", async () => {
    const storage = new MemoryStorage();
    const a = await session(storage);
    a.console.warn("[warning] from A");
    a.fire("pagehide");
    // B opened before A's next line, and writes after it.
    const b = await session(storage);
    storage.map.set(
      KEY,
      JSON.stringify({ v: 1, entries: [...stored(storage), { t: Date.now(), level: "warn", text: "[warning] A, later", s: "a-later" }] }),
    );
    b.console.warn("[warning] from B");
    b.fire("pagehide");
    expect(stored(storage).map((e) => e.text)).toEqual(
      expect.arrayContaining(["[warning] from A", "[warning] A, later", "[warning] from B"]),
    );
  });

  it("shows the earlier sessions' lines above this session's in the export", async () => {
    const storage = new MemoryStorage();
    const first = await session(storage);
    first.console.warn("[warning] coins claim stalled waiting for coins", { topUpId: "0xabc" });
    vi.advanceTimersByTime(2000);

    const second = await session(storage);
    second.console.log("[coinage] armed: id=next");
    const text = second.capture.formatLogsAsText();
    expect(text).toMatch(/kept: {5}on, 2 line\(s\) from earlier sessions/);
    const earlier = text.indexOf("── earlier sessions: 2 line(s)");
    const stall = text.indexOf("coins claim stalled waiting for coins");
    const now = text.indexOf("── this session ──");
    const armed = text.indexOf("[coinage] armed: id=next");
    expect(earlier).toBeGreaterThan(0);
    expect(stall).toBeGreaterThan(earlier);
    expect(now).toBeGreaterThan(stall);
    expect(armed).toBeGreaterThan(now);
    expect(text).toContain('"topUpId": "0xabc"');
    // This session's own start line says it found them.
    expect(second.capture.getCapturedLogs()[0].text).toMatch(/^\[session\] start .* \(2 line\(s\) kept from earlier sessions\)$/);
  });

  it("carries a hang across two restarts in a row", async () => {
    const storage = new MemoryStorage();
    const first = await session(storage);
    first.console.warn("[warning] the hang");
    vi.advanceTimersByTime(2000);
    await session(storage);
    vi.advanceTimersByTime(2000);
    const third = await session(storage);
    expect(third.capture.getEarlierSessionLogs().map((e) => e.text)).toContain("[warning] the hang");
  });

  it("drops the oldest lines past its cap", async () => {
    const storage = new MemoryStorage();
    const { console } = await session(storage);
    for (let i = 0; i < 700; i++) console.log(`[coinage] line ${i}`);
    vi.advanceTimersByTime(5000);
    const entries = stored(storage);
    expect(entries).toHaveLength(600);
    expect(entries.at(-1)?.text).toBe("[coinage] line 699");
    expect(entries[0].text).toBe("[coinage] line 100");
  });

  it("shortens long lines it keeps", async () => {
    const storage = new MemoryStorage();
    const { console } = await session(storage);
    console.error("[error] " + "x".repeat(5000));
    vi.advanceTimersByTime(2000);
    expect(stored(storage).at(-1)?.text).toHaveLength(1000);
  });

  it("starts afresh over garbage under its key", async () => {
    const storage = new MemoryStorage();
    storage.map.set(KEY, "{not json");
    const { console, capture } = await session(storage);
    expect(capture.getEarlierSessionLogs()).toEqual([]);
    console.warn("[warning] fresh");
    vi.advanceTimersByTime(2000);
    expect(stored(storage).map((e) => e.text)).toContain("[warning] fresh");
  });

  it("ignores a tail of another shape", async () => {
    const storage = new MemoryStorage();
    storage.map.set(KEY, JSON.stringify({ v: 2, entries: [{ t: 1, level: "warn", text: "x", s: "a" }] }));
    const { capture } = await session(storage);
    expect(capture.getEarlierSessionLogs()).toEqual([]);
  });

  it("turns itself off when storage is full, without throwing or logging", async () => {
    const storage = new MemoryStorage();
    const { console, upstream, capture } = await session(storage);
    storage.failWrites = true;
    console.warn("[warning] one");
    expect(() => vi.advanceTimersByTime(2000)).not.toThrow();
    expect(storage.writes).toBe(2); // the write, and one retry with half the lines
    // Halved once for the retry, not again after it failed.
    expect(capture.getCapturedLogs()).toHaveLength(2);
    console.warn("[warning] two");
    vi.advanceTimersByTime(5000);
    expect(storage.writes).toBe(2);
    // Nothing it did reached the console: only the two lines above.
    expect(upstream.warn).toHaveBeenCalledTimes(2);
    expect(upstream.error).not.toHaveBeenCalled();
    expect(capture.formatLogsAsText()).toContain("kept:     off: storage full");
    expect(capture.getCapturedLogs().map((e) => e.text)).toContain("[warning] two");
  });

  it("keeps the lines it holds when it gives up on a full storage, halving them only for the retry", async () => {
    const storage = new MemoryStorage();
    const first = await session(storage);
    for (let i = 0; i < 40; i++) first.console.warn(`[warning] old ${i}`);
    first.fire("pagehide");
    const second = await session(storage);
    storage.failWrites = true;
    second.console.warn("[warning] new");
    vi.advanceTimersByTime(2000);
    expect(second.capture.formatLogsAsText()).toContain("kept:     off: storage full");
    // 41 earlier lines plus 2 of this session's, halved once.
    expect(second.capture.getEarlierSessionLogs().length).toBeGreaterThanOrEqual(19);
  });

  it("keeps lines again after the merchant clears a full log", async () => {
    const storage = new MemoryStorage();
    const { console, capture } = await session(storage);
    storage.failWrites = true;
    console.warn("[warning] one");
    vi.advanceTimersByTime(2000);
    expect(capture.formatLogsAsText()).toContain("kept:     off: storage full");
    storage.failWrites = false;
    capture.clearCapturedLogs();
    console.warn("[warning] after the clear");
    vi.advanceTimersByTime(2000);
    expect(stored(storage).map((e) => e.text)).toEqual(["[warning] after the clear"]);
  });

  it("works as before where the frame has no storage", async () => {
    const { console, capture } = await session(null);
    console.warn("[warning] still captured");
    vi.advanceTimersByTime(2000);
    const text = capture.formatLogsAsText();
    expect(text).toContain("kept:     off: unavailable");
    expect(text).toContain("[warning] still captured");
    expect(text).not.toContain("earlier sessions");
  });

  it("forgets the kept lines when the merchant clears the log", async () => {
    const storage = new MemoryStorage();
    const first = await session(storage);
    first.console.warn("[warning] old");
    vi.advanceTimersByTime(2000);
    const second = await session(storage);
    second.capture.clearCapturedLogs();
    expect(storage.getItem(KEY)).toBeNull();
    expect(second.capture.getEarlierSessionLogs()).toEqual([]);
    expect(second.capture.formatLogsAsText()).not.toContain("[warning] old");
  });

  it("puts header lines others set into the export", async () => {
    const { capture } = await session(new MemoryStorage());
    capture.setLogHeader("host", "wire=truapi env=desktop-webview truapi=0.33.0");
    expect(capture.formatLogsAsText()).toContain("host:     wire=truapi env=desktop-webview truapi=0.33.0");
  });
});

describe("redaction of the kept tail", () => {
  it("keeps a secret redacted after a restart, when nothing has registered it again", async () => {
    const storage = new MemoryStorage();
    const first = await session(storage);
    first.scrub.registerSecret("hunter2-correct-horse");
    first.console.warn("[warning] report password is hunter2-correct-horse");
    vi.advanceTimersByTime(2000);
    expect(storage.getItem(KEY)).not.toContain("hunter2-correct-horse");

    const second = await session(storage);
    const text = second.capture.formatLogsAsText();
    expect(text).toContain("report password is [redacted]");
    expect(text).not.toContain("hunter2-correct-horse");
  });

  it("redacts the stored report passphrase from the first line on", async () => {
    const storage = new MemoryStorage();
    storage.map.set("t3rminal:manual-encryption-passphrase", "a long enough phrase");
    const { console, capture } = await session(storage);
    console.error("[error] failed with a long enough phrase in it");
    vi.advanceTimersByTime(2000);
    expect(storage.getItem(KEY)).not.toContain("a long enough phrase");
    expect(capture.formatLogsAsText()).not.toContain("a long enough phrase");
  });
});

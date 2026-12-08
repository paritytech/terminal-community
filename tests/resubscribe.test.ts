import { describe, expect, it, vi } from "vitest";
import { followAcrossInterrupts, type InterruptibleSub } from "@/lib/host/resubscribe";

/**
 * lib/host/resubscribe.ts keeps a session-long host stream (theme, account
 * status) following the host after a TrUAPI connection reset, which ends every
 * stream the SDK does not reopen itself.
 */

/** A host stream the test drives: deliver values, interrupt it. */
function host() {
  const opened: Array<{ deliver: (v: string) => void; interrupt: (r?: unknown) => void; sub: InterruptibleSub }> = [];
  const open = vi.fn((deliver: (v: string) => void) => {
    let onInterrupt: ((r?: unknown) => void) | null = null;
    const sub: InterruptibleSub = {
      unsubscribe: vi.fn(),
      onInterrupt: (cb) => {
        onInterrupt = cb;
      },
    };
    opened.push({ deliver, interrupt: (r) => onInterrupt?.(r), sub });
    return sub;
  });
  return { open, opened };
}

function timers() {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  return {
    setTimer: (fn: () => void, ms: number) => {
      const t = { fn, ms };
      pending.push(t);
      return t;
    },
    clearTimer: (t: unknown) => {
      const i = pending.indexOf(t as never);
      if (i >= 0) pending.splice(i, 1);
    },
    /** Run the next timer and let the reopen settle. */
    async fire() {
      const t = pending.shift();
      t?.fn();
      await flush();
      return t?.ms;
    },
    pending,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("followAcrossInterrupts", () => {
  it("reopens an interrupted stream and keeps delivering to the same listener", async () => {
    const h = host();
    const t = timers();
    const seen: string[] = [];
    followAcrossInterrupts(h.open, (v) => seen.push(v), { label: "t", ...t });
    await flush();
    h.opened[0].deliver("light");
    h.opened[0].interrupt(new Error("ConnectionResetError"));
    expect(await t.fire()).toBe(250);
    expect(h.open).toHaveBeenCalledTimes(2);
    h.opened[1].deliver("dark");
    expect(seen).toEqual(["light", "dark"]);
  });

  it("waits longer after each reopen that delivers nothing, and starts over after one that does", async () => {
    const h = host();
    const t = timers();
    followAcrossInterrupts(h.open, () => {}, { label: "t", ...t });
    await flush();
    h.opened[0].interrupt();
    expect(await t.fire()).toBe(250);
    h.opened[1].interrupt();
    expect(await t.fire()).toBe(1_000);
    h.opened[2].interrupt();
    expect(await t.fire()).toBe(5_000);
    h.opened[3].deliver("back");
    h.opened[3].interrupt();
    expect(await t.fire()).toBe(250);
  });

  it("gives up on a stream that never comes back, keeping the last value", async () => {
    const h = host();
    const t = timers();
    followAcrossInterrupts(h.open, () => {}, { label: "t", maxAttempts: 2, ...t });
    await flush();
    h.opened[0].interrupt();
    await t.fire();
    h.opened[1].interrupt();
    await t.fire();
    h.opened[2].interrupt();
    expect(t.pending).toHaveLength(0);
    expect(h.open).toHaveBeenCalledTimes(3);
  });

  it("reports a stream that cannot be opened at all, and does not retry it", async () => {
    const t = timers();
    const onOpenError = vi.fn();
    const open = vi.fn(async () => {
      throw new Error("theme slot unavailable");
    });
    followAcrossInterrupts(open, () => {}, { label: "t", ...t }, onOpenError);
    await flush();
    expect(onOpenError).toHaveBeenCalledOnce();
    expect(t.pending).toHaveLength(0);
  });

  it("stops cleanly: no reopen after stop, and the live stream is closed", async () => {
    const h = host();
    const t = timers();
    const stop = followAcrossInterrupts(h.open, () => {}, { label: "t", ...t });
    await flush();
    h.opened[0].interrupt();
    stop();
    expect(t.pending).toHaveLength(0);
    await flush();
    expect(h.open).toHaveBeenCalledTimes(1);

    const h2 = host();
    const stop2 = followAcrossInterrupts(h2.open, () => {}, { label: "t", ...t });
    await flush();
    stop2();
    expect(h2.opened[0].sub.unsubscribe).toHaveBeenCalledOnce();
  });

  it("closes a stream that opens after stop", async () => {
    const sub: InterruptibleSub = { unsubscribe: vi.fn() };
    let resolve!: (s: InterruptibleSub) => void;
    const stop = followAcrossInterrupts(() => new Promise<InterruptibleSub>((r) => (resolve = r)), () => {}, {
      label: "t",
    });
    await flush();
    stop();
    resolve(sub);
    await flush();
    expect(sub.unsubscribe).toHaveBeenCalledOnce();
  });
});

/**
 * In-app log capture for on-device debugging.
 *
 * Phones in the host webview have no dev console, so we mirror every
 * `console.*` call (plus uncaught errors and unhandled promise rejections)
 * into a bounded in-memory ring buffer. Settings → Logs and Settings → Report
 * a problem export it as text.
 *
 * The capture is install-once and sits *beneath* any other console wrappers
 * (e.g. the Next.js Set-warning filter in instrumentation-client.ts): we wrap
 * the native methods first, callers wrap on top of us, and every call still
 * reaches the buffer before hitting the real console.
 *
 * **The diagnostic tail outlives the session.** When a coin claim hangs, the
 * merchant's first move is to close the Polkadot app and open it again, and
 * the in-memory buffer — with the claim's whole story — goes with it. So the
 * lines that explain a payment (warnings, errors, and the payment and host
 * trace) are also kept in this frame's own `localStorage`, and the export
 * shows the ones from earlier sessions above this session's lines.
 *
 * `localStorage`, never the host's storage: a host write that fails counts
 * against the storage health that pauses sales (lib/storage/host-storage.ts),
 * shares the quota sales need, and crosses the same bridge as the claim being
 * diagnosed. A localStorage failure only turns the tail off.
 */

import { saveTextFile } from "@/lib/utils/save-file";
import { MANUAL_PASSPHRASE_STORAGE_KEY } from "@/lib/crypto/passphrase-key";
import { registerSecret, scrubText } from "@/lib/telemetry/scrub";

export type LogLevel = "log" | "info" | "warn" | "error" | "debug" | "event";

export interface LogEntry {
  /** Epoch millis when the line was captured. */
  t: number;
  level: LogLevel;
  text: string;
}

/** A line kept across sessions: `s` names the session that wrote it. */
export interface PersistedLogEntry extends LogEntry {
  s: string;
}

// Bounded so a long-running session can't grow memory without limit. Oldest
// entries are dropped first (ring buffer).
const MAX_ENTRIES = 2000;
const MAX_TEXT_LEN = 4000;

const buffer: LogEntry[] = [];
const INSTALL_FLAG = "__t3rminalLogCapture" as const;

// ── the persisted tail ──────────────────────────────────────────────────────

export const LOG_TAIL_STORAGE_KEY = "t3rminal:log-tail:v1";
/** One rolling ring across sessions, so two restarts in a row still keep the first hang. */
const TAIL_MAX_LINES = 600;
const TAIL_MAX_CHARS = 200_000;
const TAIL_LINE_LEN = 1000;
/** Writes are batched: `setItem` is synchronous and the old Sunmi WebViews are slow. */
const TAIL_DEBOUNCE_MS = 2000;
const TAIL_MAX_WAIT_MS = 5000;
/**
 * The same line again within this window is not kept again. The terminal
 * page's reachability probe says the same thing every 15 s; kept each time,
 * it would push an earlier session's claim out of the tail in a few hours,
 * and rewrite the tail every 15 s.
 */
const TAIL_REPEAT_MS = 10 * 60_000;

/**
 * Plain log/info lines worth keeping: the payment, claim and host trace.
 * Warnings and errors are always kept; debug never is.
 */
const TAIL_PREFIX =
  /^\[(?:payment(?:\.coinage)?|coinage|PendingClaims|TopUpWatcher|ClaimHandoff|UnsavedSales|HostStorage|HostAutoConnect|Host|host-reachability|session|span|allowances|breadcrumb:[\w-]+|Journey:[\w-]+)\]/;

export type TailState = "on" | "off: unavailable" | "off: storage full";

const sessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const sessionStartedAt = Date.now();
let tail: PersistedLogEntry[] = [];
let tailChars = 0;
let tailState: TailState = "off: unavailable";
let tailDirty = false;
let tailTimer: ReturnType<typeof setTimeout> | null = null;
let tailDirtySince = 0;
/** When each line was last kept, to drop repeats. */
const lastKeptAt = new Map<string, number>();

/** Extra header lines (e.g. the host's identity, once known), by label. */
const headerLines = new Map<string, string>();

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    // A sandboxed frame or disabled storage throws on access.
    return null;
  }
}

function isPersistedEntry(value: unknown): value is PersistedLogEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return typeof e.t === "number" && typeof e.level === "string" && typeof e.text === "string" && typeof e.s === "string";
}

function readTail(store: Storage): PersistedLogEntry[] {
  try {
    const raw = store.getItem(LOG_TAIL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { v?: unknown; entries?: unknown };
    if (parsed?.v !== 1 || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter(isPersistedEntry).map((e) => ({ ...e, text: e.text.slice(0, TAIL_LINE_LEN) }));
  } catch {
    // Garbage under the key: start a fresh tail, the next write replaces it.
    return [];
  }
}

function trimTail(maxLines: number, maxChars: number): void {
  let drop = Math.max(0, tail.length - maxLines);
  let chars = tailChars;
  for (let i = 0; i < drop; i++) chars -= tail[i].text.length;
  while (drop < tail.length && chars > maxChars) {
    chars -= tail[drop].text.length;
    drop++;
  }
  if (drop > 0) tail.splice(0, drop);
  tailChars = chars;
}

function keepInTail(level: LogLevel, text: string, t: number): boolean {
  if (tailState !== "on" || level === "debug") return false;
  if (level !== "warn" && level !== "error" && !TAIL_PREFIX.test(text)) return false;
  // Scrubbed now, not only at export: after a restart the secret may not be
  // registered again before the merchant exports.
  const kept = scrubText(text).slice(0, TAIL_LINE_LEN);
  const key = `${level}|${kept}`;
  const keptBefore = lastKeptAt.get(key);
  if (keptBefore !== undefined && t - keptBefore < TAIL_REPEAT_MS) return false; // in the buffer, not again in the tail
  if (lastKeptAt.size >= 500) lastKeptAt.clear();
  lastKeptAt.set(key, t);
  tail.push({ t, level, text: kept, s: sessionId });
  tailChars += kept.length;
  trimTail(TAIL_MAX_LINES, TAIL_MAX_CHARS);
  return true;
}

/**
 * Write the tail out. Never logs: a console call here would land back in
 * `push` and schedule another write.
 */
function flushTail(): void {
  if (tailTimer) clearTimeout(tailTimer);
  tailTimer = null;
  if (!tailDirty || tailState !== "on") return;
  tailDirty = false;
  const store = storage();
  if (!store) {
    tailState = "off: unavailable";
    return;
  }
  // Another live session on this origin (a second tab) writes the same key:
  // its lines come from storage, ours from memory, so neither erases the other.
  // A Clear in that session reaches this one the same way.
  const others = readTail(store).filter((e) => e.s !== sessionId);
  tail = [...others, ...tail.filter((e) => e.s === sessionId)].sort((a, b) => a.t - b.t);
  tailChars = tail.reduce((n, e) => n + e.text.length, 0);
  trimTail(TAIL_MAX_LINES, TAIL_MAX_CHARS);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      store.setItem(LOG_TAIL_STORAGE_KEY, JSON.stringify({ v: 1, entries: tail }));
      return;
    } catch {
      // Most likely the origin's quota: keep the newer half and try once more.
      // Not after the last try: the lines are still worth exporting from memory.
      if (attempt === 0) trimTail(Math.floor(tail.length / 2), Math.floor(TAIL_MAX_CHARS / 2));
    }
  }
  tailState = "off: storage full";
}

function scheduleTailFlush(): void {
  const now = Date.now();
  if (!tailDirty) tailDirtySince = now;
  tailDirty = true;
  if (now - tailDirtySince >= TAIL_MAX_WAIT_MS) {
    flushTail();
    return;
  }
  if (tailTimer) clearTimeout(tailTimer);
  const wait = Math.min(TAIL_DEBOUNCE_MS, TAIL_MAX_WAIT_MS - (now - tailDirtySince));
  tailTimer = setTimeout(flushTail, wait);
}

function push(level: LogLevel, text: string): void {
  const t = Date.now();
  buffer.push({ t, level, text: text.slice(0, MAX_TEXT_LEN) });
  if (buffer.length > MAX_ENTRIES) buffer.splice(0, buffer.length - MAX_ENTRIES);
  if (keepInTail(level, text, t)) scheduleTailFlush();
}

/**
 * Load the tail the earlier sessions left. Part of install, before any line of
 * this session is captured.
 */
function openTail(): void {
  const store = storage();
  if (!store) return;
  try {
    // The report passphrase lives in this same storage; make sure no line
    // carrying it is kept or exported, even before anything reads it.
    registerSecret(store.getItem(MANUAL_PASSPHRASE_STORAGE_KEY));
  } catch {
    // Unreadable storage: the probe below turns the tail off.
  }
  tail = readTail(store);
  tailChars = tail.reduce((n, e) => n + e.text.length, 0);
  tailState = "on";
  trimTail(TAIL_MAX_LINES, TAIL_MAX_CHARS);
}

/** Write the tail now, ahead of the page going away. */
function flushOnHide(): void {
  if (typeof document !== "undefined" && document.visibilityState !== "hidden") return;
  flushTail();
}

/** Best-effort serialization of a single console argument. */
function stringifyArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) {
    return `${arg.name}: ${arg.message}${arg.stack ? `\n${arg.stack}` : ""}`;
  }
  if (arg === undefined) return "undefined";
  if (arg === null) return "null";
  if (typeof arg === "object") {
    try {
      const seen = new WeakSet();
      return JSON.stringify(
        arg,
        (_k, v) => {
          if (typeof v === "bigint") return `${v}n`;
          if (typeof v === "object" && v !== null) {
            if (seen.has(v)) return "[Circular]";
            seen.add(v);
          }
          return v;
        },
        2,
      );
    } catch {
      return String(arg);
    }
  }
  return String(arg);
}

function serializeArgs(args: unknown[]): string {
  return args.map(stringifyArg).join(" ");
}

/**
 * Install the capture once. Safe to call repeatedly and on the server (no-op
 * when there's no `window`).
 */
export function installLogCapture(): void {
  if (typeof window === "undefined") return;
  const w = window as typeof window & { [INSTALL_FLAG]?: true };
  if (w[INSTALL_FLAG]) return;
  w[INSTALL_FLAG] = true;

  openTail();

  const levels: LogLevel[] = ["log", "info", "warn", "error", "debug"];
  for (const level of levels) {
    const method = level as "log" | "info" | "warn" | "error" | "debug";
    const upstream = window.console[method].bind(window.console);
    window.console[method] = (...args: unknown[]) => {
      try {
        push(level, serializeArgs(args));
      } catch {
        // Never let capture break logging.
      }
      return upstream(...args);
    };
  }

  window.addEventListener("error", (e) => {
    const msg = e.error instanceof Error
      ? stringifyArg(e.error)
      : `${e.message} (${e.filename}:${e.lineno}:${e.colno})`;
    push("error", `[window.onerror] ${msg}`);
  });

  window.addEventListener("unhandledrejection", (e) => {
    push("error", `[unhandledrejection] ${stringifyArg(e.reason)}`);
  });

  // A swipe-kill comes after the app is backgrounded: write the tail then,
  // so at most the lines of the last moment are lost.
  window.addEventListener("pagehide", () => flushTail());
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", flushOnHide);

  const earlier = tail.length;
  push(
    "info",
    `[session] start ${sessionId}${earlier > 0 ? ` (${earlier} line(s) kept from earlier sessions)` : ""}`,
  );
}

export function getCapturedLogs(): readonly LogEntry[] {
  return buffer;
}

/** The kept lines that earlier sessions wrote, oldest first. */
export function getEarlierSessionLogs(): readonly PersistedLogEntry[] {
  return tail.filter((e) => e.s !== sessionId);
}

/**
 * Add (or replace) a line in the export header, e.g. `host` once the host
 * has said who it is. The line goes through the same scrub as the rest.
 */
export function setLogHeader(label: string, value: string): void {
  headerLines.set(label, value);
}

/** Forget every captured line: this session's and the kept tail. */
export function clearCapturedLogs(): void {
  buffer.length = 0;
  tail = [];
  tailChars = 0;
  tailDirty = false;
  lastKeptAt.clear();
  if (tailTimer) clearTimeout(tailTimer);
  tailTimer = null;
  try {
    const store = storage();
    store?.removeItem(LOG_TAIL_STORAGE_KEY);
    // The room the tail held is free again: keep lines again. Should the
    // quota still be gone, the next write turns it off once more.
    if (store && tailState === "off: storage full") tailState = "on";
  } catch {
    // Nothing more to do: the next write replaces it.
  }
}

/** Test-only: forget the install and every captured line, without touching storage. */
export function _resetLogCaptureForTests(): void {
  buffer.length = 0;
  tail = [];
  tailChars = 0;
  tailState = "off: unavailable";
  tailDirty = false;
  lastKeptAt.clear();
  if (tailTimer) clearTimeout(tailTimer);
  tailTimer = null;
  headerLines.clear();
}

/** Test-only: write any pending tail now. */
export function _flushLogTailForTests(): void {
  flushTail();
}

function formatLine(e: LogEntry): string {
  return `${new Date(e.t).toISOString()} ${e.level.toUpperCase().padEnd(5)} ${e.text}`;
}

/** Render the buffer (with a small diagnostic header) as plain text. */
export function formatLogsAsText(): string {
  const earlier = getEarlierSessionLogs();
  const header = [
    `T3RMINAL logs`,
    `exported: ${new Date().toISOString()}`,
    `entries:  ${buffer.length}`,
    typeof navigator !== "undefined" ? `ua:       ${navigator.userAgent}` : "",
    process.env.NEXT_PUBLIC_COMMIT_SHA ? `commit:   ${process.env.NEXT_PUBLIC_COMMIT_SHA}` : "",
    process.env.NEXT_PUBLIC_NETWORK ? `network:  ${process.env.NEXT_PUBLIC_NETWORK}` : "",
    ...[...headerLines].map(([label, value]) => `${`${label}:`.padEnd(10)}${value}`),
    `session:  ${sessionId}, started ${new Date(sessionStartedAt).toISOString()}`,
    `kept:     ${tailState}${tailState === "on" ? `, ${earlier.length} line(s) from earlier sessions` : ""}`,
    "─".repeat(40),
  ]
    .filter(Boolean)
    .join("\n");

  const sections: string[] = [];
  if (earlier.length > 0) {
    sections.push(
      `── earlier sessions: ${earlier.length} line(s), warnings, errors and the payment trace only ──`,
      ...earlier.map((e) => `${formatLine(e)} [session ${e.s}]`),
      `── this session ──`,
    );
  }
  sections.push(...buffer.map(formatLine));

  return scrubText(`${header}\n${sections.join("\n")}\n`);
}


async function downloadText(text: string, filename: string): Promise<void> {
  await saveTextFile(filename, text, "text/plain");
}

function logsFilename(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `t3rminal-logs-${stamp}.txt`;
}

/** Download the captured logs as a .txt file. */
export async function downloadLogsTxt(): Promise<void> {
  await downloadText(formatLogsAsText(), logsFilename());
}

export type ShareLogsResult = "shared" | "copied" | "downloaded" | "cancelled";

/**
 * Export the captured logs, preferring the most useful channel available:
 * Web Share (file attachment, best inside the mobile host) → clipboard →
 * file download. Returns which channel was used so the UI can confirm.
 */
export async function shareLogs(): Promise<ShareLogsResult> {
  const text = formatLogsAsText();
  const filename = logsFilename();

  // 1. Web Share API — file attachment when supported, else plain text.
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      const file = typeof File !== "undefined"
        ? new File([text], filename, { type: "text/plain" })
        : null;
      if (file && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: "T3RMINAL logs" });
      } else {
        await navigator.share({ title: "T3RMINAL logs", text });
      }
      return "shared";
    } catch (err) {
      // User dismissed the share sheet — don't fall through to a download.
      if (err instanceof Error && err.name === "AbortError") return "cancelled";
      // Any other failure: fall through to the next channel.
    }
  }

  // 2. Clipboard.
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return "copied";
    }
  } catch {
    // fall through to download
  }

  // 3. File download.
  await downloadText(text, filename);
  return "downloaded";
}

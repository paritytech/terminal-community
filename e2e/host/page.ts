// Browser entry of the Terminal's own test host.
// Bundled by esbuild (iife) and inlined into the host HTML. Runs in the
// TOP-level page; only the product <iframe> ever reloads, so every Map below
// survives product reloads by construction (like a real host surviving an
// app restart).
import {
  createContainer,
  createIframeProvider,
  deriveProductEntropy,
  derivationIndexBytes,
  type Container,
} from "@novasamatech/host-container";
import {
  DeriveEntropyErr,
  GenericError,
  PaymentBalanceErr,
  PaymentTopUpErr,
  PaymentTopUpStatusErr,
  PreimageSubmitErr,
  RequestCredentialsErr,
  SigningErr,
  StorageErr,
  toHex,
  type CodecType,
  type PaymentTopUpStatus,
  type SignedStatement,
  type Theme,
} from "@novasamatech/host-api";
import { blake2b256 } from "@polkadot-labs/hdkd-helpers";
import { devRoot, getPublicKey, productSecret, sign } from "./keys";
import { createTruApiServer, type CallOutcome, type TruApiServer } from "./truapi-server";
import { TRUAPI_CHANNEL, TRUAPI_RESET, hostProductId, speaksTruApi, type TruApiHello } from "./protocol";
import type {
  AccountGetMode,
  BalanceMode,
  HostConfig,
  HostEvent,
  Hex,
  StorageMode,
  TopUpAnswer,
  TopUpRecord,
  TopUpScript,
  ThemeInput,
  TopUpStatusWire,
} from "./protocol";

declare global {
  interface Window {
    __T3_HOST_CONFIG__?: HostConfig;
    __t3HostEmit?: (event: HostEvent) => void; // page.exposeBinding
    __T3_HOST__?: ReturnType<typeof createControl>;
  }
}

type Status = CodecType<typeof PaymentTopUpStatus>;
type Stmt = CodecType<typeof SignedStatement>;

const hex = (b: Uint8Array) => toHex(b) as Hex;
const unhex = (h: string) => Uint8Array.from((h.startsWith("0x") ? h.slice(2) : h).match(/../g) ?? [], (x) => parseInt(x, 16));
const emit = (e: HostEvent) => {
  try { window.__t3HostEmit?.(e); } catch { /* fixture gone */ }
};

// ── state that outlives product reloads ─────────────────────────────────
const cfg = window.__T3_HOST_CONFIG__!;
const root = devRoot(cfg.root);
const storage = new Map<string, Uint8Array>();
const preimages = new Map<Hex, Uint8Array>();
const statements: Stmt[] = [];
const topUps = new Map<Hex, TopUpRecord>();
const permissionAnswers = new Map<string, boolean>(); // default: grant
const devicePermissionAnswers = new Map<string, boolean>();
let balance = BigInt(cfg.balance);
let balanceMode: BalanceMode = cfg.balanceMode ?? "send";
let theme: CodecType<typeof Theme> = toTheme(cfg.theme);
let accountConnected = cfg.signedIn ?? true;
let accountGetMode: AccountGetMode = cfg.accountGetMode ?? "ok";
let storageMode: StorageMode = cfg.storageMode ?? "ok";
let entropyMode: "derive" | "error" = cfg.entropyMode ?? "derive";
const topUpAnswers: Array<{ answer: TopUpAnswer; times: number }> = [];
let statementHold = false;
const heldStatementSubscriptions: Array<() => void> = [];
let topUpScript: TopUpScript = cfg.topUpScript ?? [
  { status: { tag: "Detecting" }, afterMs: 50 },
  { status: { tag: "Claiming" }, afterMs: 150 },
  { status: { tag: "Claimed", finalized: false }, afterMs: 150 },
  // finality is left to the spec: host.emitTopUpStatus(id, { tag: "Claimed", finalized: true })
];
for (const [key, json] of Object.entries(cfg.storage ?? {})) {
  storage.set(key, new TextEncoder().encode(JSON.stringify(json)));
}

// Live subscribers, tagged with the product document generation that opened
// them. A product document that goes away never sends `stop` for its
// subscriptions; restartProduct() bumps the generation and drops the old
// ones. (The handshake cannot mark the boundary: the product posts its first
// subscribe before its handshake request.) Reloads the product does on its
// own leave stale subscribers behind; sending to them is harmless.
let generation = 0;
type Sub<T> = { gen: number; send: (v: T) => void; interrupt?: () => void };
const themeSubs = new Set<Sub<CodecType<typeof Theme>>>();
const balanceSubs = new Set<Sub<{ available: bigint }>>();
const accountSubs = new Set<Sub<"connected" | "disconnected">>();
function setAccountConnected(c: boolean): void {
  accountConnected = c;
  accountSubs.forEach((s) => s.send(c ? "connected" : "disconnected"));
}
const statementSubs = new Set<Sub<Stmt> & { matches: (s: Stmt) => boolean; topics: Hex[] }>();
type StatusInterrupt = "NotFound" | { Unknown: string };
const topUpSubs = new Map<Hex, Set<Sub<Status> & { interruptWith: (reason: StatusInterrupt) => void }>>();
const preimageSubs = new Map<Hex, Set<Sub<Uint8Array | null>>>();
const storageSubs = new Map<string, Set<Sub<{ value: Uint8Array | undefined }>>>();

function track<T>(set: Set<T>, sub: T): () => void {
  set.add(sub);
  return () => void set.delete(sub);
}

function toTheme(t: ThemeInput): CodecType<typeof Theme> {
  if (typeof t === "object") return { name: { tag: "Custom", value: t.custom }, variant: t.variant };
  return { name: { tag: "Default", value: undefined }, variant: t === "dark" ? "Dark" : "Light" };
}

function toStatus(w: TopUpStatusWire): Status {
  switch (w.tag) {
    case "Detecting": return { tag: "Detecting", value: undefined };
    case "Claiming": return { tag: "Claiming", value: undefined };
    case "Claimed": return { tag: "Claimed", value: { finalized: w.finalized } };
    case "ClaimedPartially": return { tag: "ClaimedPartially", value: { actualClaimed: BigInt(w.actualClaimed) } };
    case "NotClaimed": return { tag: "NotClaimed", value: undefined };
  }
}
const isTerminal = (w: TopUpStatusWire) =>
  (w.tag === "Claimed" && w.finalized) || w.tag === "ClaimedPartially" || w.tag === "NotClaimed";

function productKey(productId: string, index: Parameters<typeof derivationIndexBytes>[0]) {
  return productSecret(root, productId, derivationIndexBytes(index));
}

// ── wiring ──────────────────────────────────────────────────────────────
function wire(container: Container, productId: string): void {
  container.subscribeProductConnectionStatus((status) => emit({ type: "connection", status }));

  // No chain is served: the coins flow never reads one, and the app opens no
  // connection of its own, so the run is hermetic.
  container.handleFeatureSupported((_feature, { ok }) => ok(false));

  // accounts
  container.handleAccountConnectionStatusSubscribe((_, send) => {
    send(accountConnected ? "connected" : "disconnected");
    return track(accountSubs, { gen: generation, send });
  });
  container.handleAccountGet(([dotnsId, index], { ok, err }) => {
    emit({ type: "accountGet", productId: dotnsId, index: JSON.stringify(index) });
    if (accountGetMode === "hang") return new Promise<never>(() => {});
    if (!accountConnected || accountGetMode === "NotConnected") return err(new RequestCredentialsErr.NotConnected());
    if (accountGetMode === "Rejected") return err(new RequestCredentialsErr.Rejected());
    return ok({ publicKey: getPublicKey(productKey(dotnsId, index)) });
  });
  container.handleGetLegacyAccounts((_, { ok }) =>
    ok(cfg.legacyAccounts ? [{ publicKey: getPublicKey(root), name: cfg.root }] : []),
  );
  container.handleSignRaw(({ account: [dotnsId, index], payload }, { ok, err }) => {
    if (!accountConnected) return err(new SigningErr.Rejected());
    const bytes = payload.tag === "Bytes" ? payload.value : new TextEncoder().encode(payload.value);
    return ok({ signature: hex(sign(productKey(dotnsId, index), bytes)), signedTransaction: undefined });
  });

  // theme / storage
  container.handleThemeSubscribe((_, send) => {
    send(theme);
    return track(themeSubs, { gen: generation, send });
  });
  container.handleLocalStorageRead((key, { ok, err }) =>
    storageMode === "Unknown" ? err(new StorageErr.Unknown({ reason: "test: bridge unhealthy" })) : ok(storage.get(key)),
  );
  container.handleLocalStorageWrite(([key, value], { ok, err }) => {
    if (storageMode !== "ok") emit({ type: "storageWriteRejected", key, mode: storageMode });
    if (storageMode === "Full") return err(new StorageErr.Full());
    if (storageMode === "Unknown") return err(new StorageErr.Unknown({ reason: "test: bridge unhealthy" }));
    storage.set(key, value);
    emit({ type: "storageWrite", key });
    storageSubs.get(key)?.forEach((s) => s.send({ value }));
    return ok(undefined);
  });
  container.handleLocalStorageClear((key, { ok }) => {
    storage.delete(key);
    storageSubs.get(key)?.forEach((s) => s.send({ value: undefined }));
    return ok(undefined);
  });
  container.handleLocalStorageSubscribe(({ key }, send) => {
    send({ value: storage.get(key) });
    const set = storageSubs.get(key) ?? new Set();
    storageSubs.set(key, set);
    return track(set, { gen: generation, send });
  });

  // entropy (RFC-0007, deterministic per productId+key — the QR's X25519 key)
  container.handleDeriveEntropy((key, { ok, err }) => {
    emit({ type: "entropy", keyHex: hex(key) });
    if (entropyMode === "error") return err(new DeriveEntropyErr.Unknown({ reason: "test: no entropy" }));
    return ok(deriveProductEntropy(root.slice(0, 32), productId, key));
  });

  // permissions — StatementSubmit/PreimageSubmit are gated by the container
  // through this handler before the submit handler runs.
  container.handlePermission((perm, { ok }) => {
    const granted = permissionAnswers.get(perm.tag) ?? true;
    emit({ type: "permission", tag: perm.tag, granted });
    return ok(granted);
  });
  container.handleDevicePermission((request, { ok }) => {
    const granted = devicePermissionAnswers.get(request) ?? true;
    emit({ type: "devicePermission", request, granted });
    return ok(granted);
  });
  container.handleRequestResourceAllocation((resources, { ok }) => {
    emit({ type: "resourceAllocation", resources: resources.map((r) => r.tag) });
    return ok(resources.map(() => ({ tag: "Allocated" as const, value: undefined })));
  });
  container.handleNavigateTo((url, { ok }) => {
    emit({ type: "navigate", url });
    return ok(undefined);
  });

  // statement store — the payer's cheque arrives here
  container.handleStatementStoreSubscribe((filter, send) => {
    const want = filter.value.map(hex);
    emit({ type: "statementSubscribe", filter: filter.tag, topics: want });
    const matches = (s: Stmt) => {
      if (want.length === 0) return true;
      const have = s.topics.map(hex);
      return filter.tag === "MatchAll" ? want.every((t) => have.includes(t)) : want.some((t) => have.includes(t));
    };
    let off: (() => void) | null = null;
    let closed = false;
    const open = () => {
      if (closed) return;
      // replay what the store already holds — a cheque injected before the
      // terminal subscribed must still be seen (real store semantics)
      send({ statements: statements.filter(matches), isComplete: true });
      off = track(statementSubs, {
        gen: generation,
        matches,
        topics: want,
        send: (s) => send({ statements: [s], isComplete: true }),
      });
    };
    // While held, the subscription opens only on release (see
    // holdStatementSubscriptions): lets a spec post a cheque first.
    if (statementHold) heldStatementSubscriptions.push(open);
    else open();
    return () => {
      closed = true;
      off?.();
      emit({ type: "statementUnsubscribe", topics: want });
    };
  });
  container.handleStatementStoreSubmit((statement, { ok }) => {
    statements.push(statement);
    emit({ type: "statementSubmit", topics: statement.topics.map(hex) });
    statementSubs.forEach((s) => s.matches(statement) && s.send(statement));
    return ok(undefined);
  });

  // preimages (Bulletin through the host)
  container.handlePreimageSubmit((value, { ok, err }) => {
    if (permissionAnswers.get("PreimageSubmit") === false) return err(new PreimageSubmitErr.Unknown({ reason: "denied" }));
    const key = hex(blake2b256(value));
    preimages.set(key, value);
    emit({ type: "preimageSubmit", key });
    preimageSubs.get(key)?.forEach((s) => s.send(value));
    return ok(key);
  });
  container.handlePreimageLookupSubscribe((key, send) => {
    const k = key.toLowerCase() as Hex;
    emit({ type: "preimageLookup", key: k, found: preimages.has(k) });
    send(preimages.get(k) ?? null);
    const set = preimageSubs.get(k) ?? new Set();
    preimageSubs.set(k, set);
    return track(set, { gen: generation, send });
  });

  // payments — balance
  container.handlePaymentBalanceSubscribe((_, send, interrupt) => {
    emit({ type: "balanceSubscribe" });
    if (balanceMode === "PermissionDenied") { interrupt(new PaymentBalanceErr.PermissionDenied()); return () => {}; }
    if (balanceMode === "Unsupported") { interrupt(new PaymentBalanceErr.Unknown({ reason: "Unsupported" })); return () => {}; }
    // What host-container answers when the host registers no balance handler.
    if (balanceMode === "NotImplemented") { interrupt(new PaymentBalanceErr.Unknown({ reason: "Not implemented" })); return () => {}; }
    if (balanceMode === "send") send({ available: balance });
    return track(balanceSubs, { gen: generation, send });
  });

  // payments — top up (registration only; the outcome goes over status subscribe)
  container.handlePaymentTopUp(({ into, amount, source, id }, { ok, err }) => {
    const result = registerTopUp({
      idHex: hex(id),
      amount,
      into: into ?? null,
      source:
        source.tag === "Coins" ? { tag: "Coins", keys: source.value.map(hex) }
        : source.tag === "PrivateKey" ? { tag: "PrivateKey", key: hex(source.value) }
        : { tag: "ProductAccount", index: source.value },
    });
    switch (result.kind) {
      case "hang": return new Promise<never>(() => {});
      case "AlreadyExists": return err(new PaymentTopUpErr.AlreadyExists());
      case "SourceBusy": return err(new PaymentTopUpErr.SourceBusy());
      case "InvalidSource": return err(new PaymentTopUpErr.InvalidSource());
      case "Unknown": return err(new PaymentTopUpErr.Unknown({ reason: result.reason }));
      case "Unsupported": case "HostFailure": throw new Error("unreachable: TrUAPI-only answer");
    }
    return ok(undefined);
  });

  container.handlePaymentTopUpStatusSubscribe((id, send, interrupt) => {
    const idHex = hex(id);
    const record = topUps.get(idHex);
    emit({ type: "topUpStatusSubscribe", idHex, known: !!record });
    if (!record) {
      interrupt(new PaymentTopUpStatusErr.NotFound());
      return () => {};
    }
    // "keep that status readable indefinitely": a late subscriber gets the latest status
    const last = record.statuses.at(-1);
    if (last) send(toStatus(last));
    if (record.terminal) return () => {};
    const set = topUpSubs.get(idHex) ?? new Set();
    topUpSubs.set(idHex, set);
    const off = track(set, {
      gen: generation,
      send,
      interruptWith: (r: StatusInterrupt) =>
        (interrupt as (e: unknown) => void)(
          r === "NotFound" ? new PaymentTopUpStatusErr.NotFound() : new PaymentTopUpStatusErr.Unknown({ reason: r.Unknown }),
        ),
    });
    return () => {
      off();
      emit({ type: "topUpStatusUnsubscribe", idHex });
    };
  });
}

// ── wiring: TrUAPI ───────────────────────────────────────────────────────
// The same host, spoken over the TrUAPI wire (./truapi-server.ts): every
// handler reads and writes the state above, so a spec drives both runtimes
// through one control surface. Values cross as hex here where codec 1 uses
// bytes; error tags are the TrUAPI ones.
type TruIndex = { tag: "Index"; value: number } | { tag: "Raw"; value: string };
type TruStmt = {
  proof: { tag: string; value: unknown };
  decryptionKey?: string;
  expiry?: bigint;
  channel?: string;
  topics: string[];
  data?: string;
};

const truIndex = (i: TruIndex): Parameters<typeof derivationIndexBytes>[0] =>
  i.tag === "Index" ? { tag: "Index", value: i.value } : ({ tag: "Raw", value: unhex(i.value) } as never);
const ok = (value: unknown = undefined): CallOutcome => ({ ok: value });
const domain = (tag: string, value?: unknown): CallOutcome => ({ domain: { tag, value } });
const unknownErr = (reason: string): CallOutcome => domain("Unknown", { reason });

/** Bytes ↔ hex, deep, for statement proofs (whose variants differ only in field names). */
function mapBytes(v: unknown, toTru: boolean): unknown {
  if (toTru && v instanceof Uint8Array) return hex(v);
  if (!toTru && typeof v === "string" && /^0x([0-9a-f]{2})*$/i.test(v)) return unhex(v);
  if (Array.isArray(v)) return v.map((x) => mapBytes(x, toTru));
  if (v && typeof v === "object" && !(v instanceof Uint8Array)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "tag" ? x : mapBytes(x, toTru)]));
  }
  return v;
}
const stmtToTru = (s: Stmt): TruStmt => ({
  proof: mapBytes(s.proof, true) as TruStmt["proof"],
  decryptionKey: s.decryptionKey && hex(s.decryptionKey),
  expiry: s.expiry,
  channel: s.channel && hex(s.channel),
  topics: s.topics.map(hex),
  data: s.data && hex(s.data),
});
const stmtFromTru = (s: TruStmt): Stmt => ({
  proof: mapBytes(s.proof, false) as Stmt["proof"],
  decryptionKey: s.decryptionKey ? unhex(s.decryptionKey) : undefined,
  expiry: s.expiry,
  channel: s.channel ? unhex(s.channel) : undefined,
  topics: s.topics.map(unhex),
  data: s.data ? unhex(s.data) : new Uint8Array(),
}) as Stmt;
const statusToTru = (w: TopUpStatusWire) => {
  const s = toStatus(w);
  return { tag: s.tag, value: s.value };
};

function wireTruApi(server: TruApiServer, productId: string): void {
  server.handle("SYSTEM_HANDSHAKE", () => ok());
  server.handle("SYSTEM_FEATURE_SUPPORTED", () => ok({ supported: false }));
  server.handle("SYSTEM_GET_PRODUCT_CONTEXT", () => ok({ productId }));
  server.handle("SYSTEM_HOST_INFO", () =>
    ok({ platform: "Web", name: "Terminal test host", version: "0", truapiVersion: "0" }));
  server.handle("SYSTEM_NAVIGATE_TO", ({ url }: { url: string }) => {
    emit({ type: "navigate", url });
    return ok();
  });

  // accounts
  server.subscribe("ACCOUNT_CONNECTION_STATUS_SUBSCRIBE", (_, sink) => {
    const send = (c: "connected" | "disconnected") => sink.send(c === "connected" ? "Connected" : "Disconnected");
    send(accountConnected ? "connected" : "disconnected");
    return track(accountSubs, { gen: generation, send });
  });
  server.handle("ACCOUNT_GET_ACCOUNT", ({ productAccountId: { dotNsIdentifier, derivationIndex } }: { productAccountId: { dotNsIdentifier: string; derivationIndex: TruIndex } }) => {
    const index = truIndex(derivationIndex);
    emit({ type: "accountGet", productId: dotNsIdentifier, index: JSON.stringify(index) });
    if (accountGetMode === "hang") return new Promise<never>(() => {});
    if (!accountConnected || accountGetMode === "NotConnected") return domain("NotConnected");
    if (accountGetMode === "Rejected") return domain("Rejected");
    return ok({ account: { publicKey: hex(getPublicKey(productKey(dotNsIdentifier, index))) } });
  });
  server.handle("ACCOUNT_REQUEST_LOGIN", () => {
    // As the core: a session that exists already is not opened again.
    const answer = cfg.loginAnswer ?? (accountConnected ? "AlreadyConnected" : "Success");
    emit({ type: "loginRequest", answer });
    if (answer === "Success") setAccountConnected(true);
    return ok(answer);
  });
  server.handle("ACCOUNT_GET_LEGACY_ACCOUNTS", () =>
    ok({ accounts: cfg.legacyAccounts ? [{ publicKey: hex(getPublicKey(root)), name: cfg.root }] : [] }));
  server.handle("SIGNING_SIGN_RAW", ({ account, payload }: { account: { dotNsIdentifier: string; derivationIndex: TruIndex }; payload: { tag: "Bytes"; value: { bytes: string } } | { tag: "Payload"; value: { payload: string } } }) => {
    if (!accountConnected) return domain("Rejected");
    const bytes = payload.tag === "Bytes" ? unhex(payload.value.bytes) : new TextEncoder().encode(payload.value.payload);
    return ok({ signature: hex(sign(productKey(account.dotNsIdentifier, truIndex(account.derivationIndex)), bytes)) });
  });

  // theme / locale / storage
  server.subscribe("THEME_SUBSCRIBE", (_, sink) => {
    const send = (t: CodecType<typeof Theme>) => sink.send({ name: { tag: t.name.tag, value: t.name.value }, variant: t.variant });
    send(theme);
    return track(themeSubs, { gen: generation, send });
  });
  server.subscribe("LOCALE_SUBSCRIBE", (_, sink) => { sink.send({ languageTag: "en-US" }); });
  server.handle("LOCAL_STORAGE_READ", ({ key }: { key: string }) => {
    if (storageMode === "Unknown") return unknownErr("test: bridge unhealthy");
    const v = storage.get(key);
    return ok({ value: v && hex(v) });
  });
  server.handle("LOCAL_STORAGE_WRITE", ({ key, value }: { key: string; value: string }) => {
    if (storageMode !== "ok") emit({ type: "storageWriteRejected", key, mode: storageMode });
    if (storageMode === "Full") return domain("Full");
    if (storageMode === "Unknown") return unknownErr("test: bridge unhealthy");
    const bytes = unhex(value);
    storage.set(key, bytes);
    emit({ type: "storageWrite", key });
    storageSubs.get(key)?.forEach((s) => s.send({ value: bytes }));
    return ok();
  });
  server.handle("LOCAL_STORAGE_CLEAR", ({ key }: { key: string }) => {
    storage.delete(key);
    storageSubs.get(key)?.forEach((s) => s.send({ value: undefined }));
    return ok();
  });
  server.subscribe("LOCAL_STORAGE_SUBSCRIBE", ({ key }: { key: string }, sink) => {
    const send = ({ value }: { value: Uint8Array | undefined }) => sink.send({ value: value && hex(value) });
    send({ value: storage.get(key) });
    const set = storageSubs.get(key) ?? new Set();
    storageSubs.set(key, set);
    return track(set, { gen: generation, send });
  });

  server.handle("ENTROPY_DERIVE", ({ context }: { context: string }) => {
    emit({ type: "entropy", keyHex: context.toLowerCase() as Hex });
    if (entropyMode === "error") return unknownErr("test: no entropy");
    return ok({ entropy: hex(deriveProductEntropy(root.slice(0, 32), productId, unhex(context))) });
  });

  // permissions — a TrUAPI core gates StatementSubmit/PreimageSubmit itself;
  // the product may also ask up front.
  server.handle("PERMISSIONS_REQUEST_REMOTE_PERMISSION", ({ permission }: { permission: { tag: string } }) => {
    const granted = permissionAnswers.get(permission.tag) ?? true;
    emit({ type: "permission", tag: permission.tag, granted });
    return ok({ granted });
  });
  server.handle("PERMISSIONS_REQUEST_DEVICE_PERMISSION", (request: string) => {
    const granted = devicePermissionAnswers.get(request) ?? true;
    emit({ type: "devicePermission", request, granted });
    return ok({ granted });
  });
  server.handle("RESOURCE_ALLOCATION_REQUEST", ({ resources }: { resources: Array<{ tag: string }> }) => {
    emit({ type: "resourceAllocation", resources: resources.map((r) => r.tag) });
    return ok({ outcomes: resources.map(() => "Allocated") });
  });

  // statement store
  server.subscribe("STATEMENT_STORE_SUBSCRIBE", (filter: { tag: "MatchAll" | "MatchAny"; value: string[] }, sink) => {
    const want = filter.value.map((t) => t.toLowerCase() as Hex);
    emit({ type: "statementSubscribe", filter: filter.tag, topics: want });
    const matches = (s: Stmt) => {
      if (want.length === 0) return true;
      const have = s.topics.map(hex);
      return filter.tag === "MatchAll" ? want.every((t) => have.includes(t)) : want.some((t) => have.includes(t));
    };
    let off: (() => void) | null = null;
    let closed = false;
    const open = () => {
      if (closed) return;
      sink.send({ statements: statements.filter(matches).map(stmtToTru), isComplete: true });
      off = track(statementSubs, {
        gen: generation,
        matches,
        topics: want,
        send: (s) => sink.send({ statements: [stmtToTru(s)], isComplete: true }),
      });
    };
    if (statementHold) heldStatementSubscriptions.push(open);
    else open();
    return () => {
      closed = true;
      off?.();
      emit({ type: "statementUnsubscribe", topics: want });
    };
  });
  server.handle("STATEMENT_STORE_SUBMIT", (statement: TruStmt) => {
    if (permissionAnswers.get("StatementSubmit") === false) return { callError: "Denied" };
    const s = stmtFromTru(statement);
    statements.push(s);
    emit({ type: "statementSubmit", topics: s.topics.map(hex) });
    statementSubs.forEach((sub) => sub.matches(s) && sub.send(s));
    return ok();
  });

  // preimages
  server.handle("PREIMAGE_SUBMIT", (valueHex: string) => {
    // A core gates the submit on the grant itself, and answers Denied.
    if (permissionAnswers.get("PreimageSubmit") === false) return { callError: "Denied" };
    const value = unhex(valueHex);
    const key = hex(blake2b256(value));
    preimages.set(key, value);
    emit({ type: "preimageSubmit", key });
    preimageSubs.get(key)?.forEach((s) => s.send(value));
    return ok(key);
  });
  server.subscribe("PREIMAGE_LOOKUP_SUBSCRIBE", ({ key }: { key: string }, sink) => {
    const k = key.toLowerCase() as Hex;
    emit({ type: "preimageLookup", key: k, found: preimages.has(k) });
    const send = (v: Uint8Array | null) => sink.send({ value: v ? hex(v) : undefined });
    send(preimages.get(k) ?? null);
    const set = preimageSubs.get(k) ?? new Set();
    preimageSubs.set(k, set);
    return track(set, { gen: generation, send });
  });

  // payments — balance
  server.subscribe("PAYMENT_BALANCE_SUBSCRIBE", (_, sink) => {
    emit({ type: "balanceSubscribe" });
    if (balanceMode === "PermissionDenied") return sink.end({ domain: { tag: "PermissionDenied" } });
    // A core whose app has no payments platform answers Unsupported. The
    // codec-1 "Not implemented" is a host failing the call rather than
    // declining it; on TrUAPI that is HostFailure (what a throwing host
    // handler becomes), and it reads as offline on both wires.
    if (balanceMode === "Unsupported") return sink.end({ callError: "Unsupported" });
    if (balanceMode === "NotImplemented") return sink.end({ callError: "HostFailure", reason: "Not implemented" });
    const send = ({ available }: { available: bigint }) => sink.send({ available });
    if (balanceMode === "send") send({ available: balance });
    return track(balanceSubs, { gen: generation, send });
  });

  // payments — top up
  server.handle("PAYMENT_TOP_UP", ({ into, amount, source, id }: {
    into?: number;
    amount: bigint;
    id: string;
    source:
      | { tag: "Coins"; value: { sr25519SecretKeys: string[] } }
      | { tag: "PrivateKey"; value: { sr25519SecretKey: string } }
      | { tag: "ProductAccount"; value: { derivationIndex: TruIndex } };
  }) => {
    const result = registerTopUp({
      idHex: id.toLowerCase() as Hex,
      amount,
      into: into ?? null,
      source:
        source.tag === "Coins" ? { tag: "Coins", keys: source.value.sr25519SecretKeys.map((k) => k.toLowerCase() as Hex) }
        : source.tag === "PrivateKey" ? { tag: "PrivateKey", key: source.value.sr25519SecretKey.toLowerCase() as Hex }
        : { tag: "ProductAccount", index: truIndex(source.value.derivationIndex) },
    });
    switch (result.kind) {
      case "hang": return new Promise<never>(() => {});
      case "accept": return ok();
      case "Unknown": return unknownErr(result.reason);
      case "Unsupported": return { callError: "Unsupported" };
      case "HostFailure": return { callError: "HostFailure", reason: result.reason };
      default: return domain(result.kind);
    }
  });
  server.subscribe("PAYMENT_TOP_UP_STATUS_SUBSCRIBE", ({ id }: { id: string }, sink) => {
    const idHex = id.toLowerCase() as Hex;
    const record = topUps.get(idHex);
    emit({ type: "topUpStatusSubscribe", idHex, known: !!record });
    if (!record) return sink.end({ domain: { tag: "TopUpNotFound" } });
    const last = record.statuses.at(-1);
    if (last) sink.send(statusToTru(last));
    // As in codec 1: after a terminal status the subscription stays open and quiet.
    if (record.terminal) return;
    const set = topUpSubs.get(idHex) ?? new Set();
    topUpSubs.set(idHex, set);
    const off = track(set, {
      gen: generation,
      send: (s: Status) => sink.send({ tag: s.tag, value: s.value }),
      interruptWith: (r: StatusInterrupt) =>
        sink.end({ domain: r === "NotFound" ? { tag: "TopUpNotFound" } : { tag: "Unknown", value: { reason: r.Unknown } } }),
    });
    return () => {
      off();
      emit({ type: "topUpStatusUnsubscribe", idHex });
    };
  });
}

type TopUpResult =
  | { kind: "accept" | "hang" | "AlreadyExists" | "SourceBusy" | "InvalidSource" | "Unsupported" }
  | { kind: "Unknown" | "HostFailure"; reason: string };

/** A top-up registration, whichever wire it came over: real host semantics first, then the forced answer. */
function registerTopUp(input: Pick<TopUpRecord, "idHex" | "into" | "source"> & { amount: bigint }): TopUpResult {
  const { idHex } = input;
  const record: TopUpRecord = {
    idHex,
    amount: input.amount.toString(),
    into: input.into,
    source: input.source,
    answer: "accept",
    statuses: [],
    terminal: false,
    at: Date.now(),
  };
  const forced = topUpAnswers[0];
  if (forced && --forced.times <= 0) topUpAnswers.shift();
  const answer: TopUpAnswer = forced?.answer ?? "accept";

  const busy = record.source.tag === "Coins" && [...topUps.values()].some(
    (t) => !t.terminal && t.source.tag === "Coins" && t.source.keys.some((k) => (record.source as { keys: Hex[] }).keys.includes(k)),
  );
  const callError = typeof answer === "object" && "callError" in answer ? answer : null;
  if (callError && !speaksTruApi(cfg.runtime)) throw new Error(`test host: ${callError.callError} is a TrUAPI answer`);
  const result =
    answer === "hang" ? "hang"
    : callError?.callError === "Unsupported" ? "Unsupported"
    : topUps.has(idHex) || answer === "AlreadyExists" ? "AlreadyExists"
    : busy || answer === "SourceBusy" ? "SourceBusy"
    : answer === "InvalidSource" ? "InvalidSource"
    : typeof answer === "object" && "Unknown" in answer ? "Unknown"
    : callError?.callError === "HostFailure" ? "HostFailure"
    : "accept";
  record.answer = result;
  emit({ type: "topUp", record });
  // A forced AlreadyExists means "the host already has this registration":
  // keep it, so the product's follow-up status subscribe finds it.
  if (result === "AlreadyExists" && !topUps.has(idHex)) {
    topUps.set(idHex, { ...record, answer: "accept" });
    runScript(idHex);
  }
  if (result === "Unknown") return { kind: "Unknown", reason: (answer as { Unknown: string }).Unknown };
  if (result === "accept" || result === "HostFailure") {
    topUps.set(idHex, record);
    runScript(idHex);
  }
  if (result === "HostFailure") return { kind: "HostFailure", reason: (answer as { reason: string }).reason };
  return { kind: result };
}

function runScript(idHex: Hex): void {
  if (topUpScript === "manual") return;
  let delay = 0;
  for (const step of topUpScript) {
    delay += step.afterMs;
    setTimeout(() => emitTopUpStatus(idHex, step.status), delay);
  }
}

function emitTopUpStatus(idHex: Hex, status: TopUpStatusWire): void {
  const record = topUps.get(idHex);
  if (!record || record.terminal) return; // host sends nothing after terminal
  record.statuses.push(status);
  record.terminal = isTerminal(status);
  if (status.tag === "Claimed" && !status.finalized) {
    balance += BigInt(record.amount);
    balanceSubs.forEach((s) => s.send({ available: balance }));
  }
  topUpSubs.get(idHex)?.forEach((s) => s.send(toStatus(status)));
  if (record.terminal) topUpSubs.delete(idHex);
}

// ── control surface (page.evaluate targets) ──────────────────────────────
function createControl(iframe: HTMLIFrameElement) {
  return {
    setTheme(t: ThemeInput) { theme = toTheme(t); themeSubs.forEach((s) => s.send(theme)); },
    setAccountConnected,
    setAccountGetMode(m: AccountGetMode) { accountGetMode = m; },
    getProductAccount(productId: string, index = 0): Hex {
      return hex(getPublicKey(productKey(productId, { tag: "Index", value: index })));
    },
    // storage (JSON as the app's host-storage writes it)
    getStorage(key: string): unknown {
      const v = storage.get(key);
      return v && v.length ? JSON.parse(new TextDecoder().decode(v)) : undefined;
    },
    seedStorage(key: string, json: unknown) { storage.set(key, new TextEncoder().encode(JSON.stringify(json))); },
    clearStorage() { storage.clear(); },
    storageKeys(): string[] { return [...storage.keys()]; },
    setStorageMode(m: StorageMode) { storageMode = m; },
    setEntropyMode(m: typeof entropyMode) { entropyMode = m; },
    // statements
    injectStatement(topicsHex: Hex[], dataHex: Hex, signerHex?: Hex, signatureHex?: Hex) {
      const s: Stmt = {
        proof: { tag: "Sr25519", value: { signer: unhex(signerHex ?? "0x" + "00".repeat(32)), signature: unhex(signatureHex ?? "0x" + "00".repeat(64)) } },
        decryptionKey: undefined, expiry: undefined, channel: undefined,
        topics: topicsHex.map(unhex), data: unhex(dataHex),
      };
      statements.push(s);
      statementSubs.forEach((sub) => sub.matches(s) && sub.send(s));
    },
    clearStatements() { statements.length = 0; },
    /** Hold new statement subscriptions unopened; releasing opens them (with replay). */
    holdStatementSubscriptions(hold: boolean) {
      statementHold = hold;
      if (!hold) heldStatementSubscriptions.splice(0).forEach((open) => open());
    },
    // balance
    setBalance(planck: string) { balance = BigInt(planck); balanceSubs.forEach((s) => s.send({ available: balance })); },
    setBalanceMode(m: BalanceMode) { balanceMode = m; },
    // top ups
    queueTopUpAnswer(answer: TopUpAnswer, times = 1) { topUpAnswers.push({ answer, times }); },
    setTopUpScript(script: TopUpScript) { topUpScript = script; },
    emitTopUpStatus,
    interruptTopUpStatus(idHex: Hex, reason: StatusInterrupt) {
      const subs = topUpSubs.get(idHex);
      topUpSubs.delete(idHex);
      subs?.forEach((s) => s.interruptWith(reason));
    },
    forgetTopUp(idHex: Hex) { topUps.delete(idHex); },
    getTopUps(): TopUpRecord[] { return [...topUps.values()]; },
    topUpSubscriberCount(idHex: Hex): number { return topUpSubs.get(idHex)?.size ?? 0; },
    statementSubscriberCount(topicHex: Hex): number {
      return [...statementSubs].filter((s) => s.topics.includes(topicHex)).length;
    },
    // permissions, preimages
    setPermission(tag: string, granted: boolean) { permissionAnswers.set(tag, granted); },
    setDevicePermission(request: string, granted: boolean) { devicePermissionAnswers.set(request, granted); },
    getPreimages(): Array<{ key: Hex; size: number }> { return [...preimages].map(([key, v]) => ({ key, size: v.length })); },
    getPreimage(key: Hex): Hex | null { const v = preimages.get(key.toLowerCase() as Hex); return v ? hex(v) : null; },
    seedPreimage(valueHex: Hex): Hex { const v = unhex(valueHex); const k = hex(blake2b256(v)); preimages.set(k, v); return k; },
    /** TrUAPI only: drop the link to the product, as a host whose core restarted. */
    resetConnection() {
      if (!truApiReset) throw new Error("test host: resetConnection is TrUAPI only");
      truApiReset();
    },
    // product lifecycle — host state survives, like a real app restart
    restartProduct(path?: string) {
      // Everything the old document subscribed to goes with it.
      generation++;
      const prune = <T extends { gen: number }>(set: Set<T>) => set.forEach((s) => s.gen < generation && set.delete(s));
      [themeSubs, balanceSubs, accountSubs, statementSubs].forEach((s) => prune(s as Set<{ gen: number }>));
      topUpSubs.forEach((s) => prune(s));
      preimageSubs.forEach((s) => prune(s));
      storageSubs.forEach((s) => prune(s));
      iframe.src = new URL(path ?? new URL(iframe.src).pathname, cfg.productUrl).href;
    },
  };
}

// ── boot ────────────────────────────────────────────────────────────────
function bootCodec1(iframe: HTMLIFrameElement, url: string, productId: string): void {
  // createIframeProvider assigns iframe.src itself — assign it NOWHERE else,
  // or the product loads twice (test-sdk 0.11 does exactly that).
  const provider = createIframeProvider({ iframe, url });
  const container = createContainer(provider, { productId });
  wire(container, productId);

  // Every product document handshakes; tell the specs a document loaded.
  let loads = 0;
  container.onDebugMessage(({ direction, payload }) => {
    if (direction !== "incoming" || payload.tag !== "host_handshake_request") return;
    emit({ type: "productLoad", generation: ++loads });
  });
}

/**
 * The product document's init script (fixture.ts) injects a
 * `__HOST_API_TRANSPORT__` and hands this page one end of a MessageChannel
 * per document. Frames cross that port as bytes.
 */
let truApiReset: (() => void) | null = null;

function createTruApiHost(productId: string) {
  const ports = new Map<string, MessagePort>();
  const server = createTruApiServer({
    send: (doc, frame) => ports.get(doc)?.postMessage(frame),
    onCall: (name, kind) => {
      if (kind === "unhandled") emit({ type: "truapiProtocol", problem: "unhandled", detail: name });
    },
    onProtocolError: (problem, detail) => emit({ type: "truapiProtocol", problem, detail }),
  });
  wireTruApi(server, productId);
  let loads = 0;
  /** A new document's link: only the newest document is the product; the rest are gone. */
  const open = (doc: string, port: MessagePort) => {
    ports.forEach((p) => p.close());
    ports.clear();
    ports.set(doc, port);
    server.open(doc);
    emit({ type: "productLoad", generation: ++loads });
  };
  return { server, ports, open };
}

function bootTruApi(iframe: HTMLIFrameElement, url: string, productId: string): void {
  const { server, ports, open } = createTruApiHost(productId);
  // The host's side of a dropped link: every stream it served ends without a
  // word, and the product learns of it through its transport's reset.
  truApiReset = () => {
    server.dropAll();
    ports.forEach((p) => p.postMessage(TRUAPI_RESET));
    emit({ type: "connectionReset" });
  };

  window.addEventListener("message", (e: MessageEvent<TruApiHello>) => {
    if (e.source !== iframe.contentWindow || e.data?.channel !== TRUAPI_CHANNEL) return;
    const { doc } = e.data;
    const [port] = e.ports;
    open(doc, port);
    port.onmessage = (m: MessageEvent<Uint8Array>) => server.receive(doc, m.data);
  });
  iframe.src = url;
}

/**
 * A TrUAPI web host, as `@parity/truapi-host` `createIframeHost` (dot.li)
 * runs it: it never speaks first and injects nothing. Every `truapi-ready`
 * from the frame gets `truapi-init` and a fresh MessagePort; the port a frame
 * first arrives on becomes that document's link.
 */
function bootTruApiWeb(iframe: HTMLIFrameElement, url: string, productId: string): void {
  const { server, open } = createTruApiHost(productId);
  let offers = 0;
  window.addEventListener("message", (e: MessageEvent<{ type?: unknown }>) => {
    if (e.source !== iframe.contentWindow || e.data?.type !== "truapi-ready") return;
    const doc = `web-${++offers}`;
    const { port1, port2 } = new MessageChannel();
    let live = false;
    port1.onmessage = (m: MessageEvent<Uint8Array>) => {
      if (!live) {
        live = true;
        open(doc, port1);
      }
      server.receive(doc, m.data);
    };
    (e.source as Window).postMessage({ type: "truapi-init" }, e.origin, [port2]);
  });
  iframe.src = url;
}

function boot(): void {
  const iframe = document.getElementById("product-frame") as HTMLIFrameElement;
  const url = new URL(cfg.initialPath, cfg.productUrl).href;
  // The frame's host (what the app reads from location.host), except on a
  // web host, which names the product itself (dot.li: terminal.paseo).
  const productId = hostProductId(cfg.runtime, cfg.productUrl);
  if (cfg.runtime === "truapi") bootTruApi(iframe, url, productId);
  else if (cfg.runtime === "truapi-web") bootTruApiWeb(iframe, url, productId);
  else bootCodec1(iframe, url, productId);
  window.__T3_HOST__ = createControl(iframe);
}

boot();

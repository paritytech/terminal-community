// e2e/host/protocol.ts — the wire between the Node fixture and the host page.
// Everything crossing page.evaluate / exposeBinding is JSON: bytes as 0x-hex,
// u128 as decimal strings.

export type Hex = `0x${string}`;

export interface HostConfig {
  productUrl: string; // "http://localhost:5199"
  initialPath: string; // "/"
  /** Dev root that the product subtree hangs off. */
  root: "Alice" | "Bob" | "Charlie" | "Dave" | "Eve" | "Ferdie";
  theme: "light" | "dark";
  balance: string; // planck
  /** Applied before the product loads, so boot-time calls see them. */
  balanceMode?: BalanceMode;
  accountGetMode?: AccountGetMode;
  entropyMode?: "derive" | "error";
  storageMode?: StorageMode;
  /** Host storage tables to seed before boot, e.g. `{ sales: [...] }`. */
  storage?: Record<string, unknown>;
  topUpScript?: TopUpScript;
  legacyAccounts: boolean;
  /**
   * The wire the host speaks. `codec1`: the native container (host-api 0.12,
   * the release phones and Desktop). `truapi`: an injected TrUAPI transport,
   * as the Rust core phone hosts publish it. `truapi-web`: a TrUAPI web host
   * as dot.li runs it (`@parity/truapi-host` `createIframeHost`) — nothing
   * injected, the frame asks with `truapi-ready` and gets a MessagePort.
   */
  runtime?: HostRuntime;
  /**
   * Whether the person is signed in to the host (default true). Signed out, a
   * TrUAPI host answers account requests `NotConnected` until the product's
   * `requestLogin` (or `host.setAccountConnected(true)`) signs them in.
   */
  signedIn?: boolean;
  /** How the host answers `requestLogin` (TrUAPI only; default "Success"). */
  loginAnswer?: LoginAnswer;
}

export type HostRuntime = "codec1" | "truapi" | "truapi-web";
export type LoginAnswer = "Success" | "AlreadyConnected" | "Rejected";

/** Whether the host speaks TrUAPI, injected or as a web host. */
export const speaksTruApi = (runtime: HostRuntime | undefined): boolean =>
  runtime === "truapi" || runtime === "truapi-web";

/**
 * The product id a TrUAPI web host runs the frame under: like dot.li, it is
 * not the frame's own host (`localhost:5199`), so a product that asked under
 * its `location.host` would get nothing.
 */
export const WEB_HOST_PRODUCT_ID = "terminal.paseo";

/** The product id a host of `runtime` runs the product under (its accounts are derived under it). */
export function hostProductId(runtime: HostRuntime | undefined, productUrl: string): string {
  return runtime === "truapi-web" ? WEB_HOST_PRODUCT_ID : new URL(productUrl).host;
}

/** postMessage tag of the product document's TrUAPI hello (fixture.ts → page.ts). */
export const TRUAPI_CHANNEL = "t3-truapi";
export type TruApiHello = { channel: typeof TRUAPI_CHANNEL; doc: string };
/** Control message on the TrUAPI port (frames are Uint8Array; this is a string). */
export const TRUAPI_RESET = "t3-truapi-reset";

/** A host theme: the light/dark pair, or a named theme as the Polkadot app sends it. */
export type ThemeInput = "light" | "dark" | { custom: string; variant: "Light" | "Dark" };

export type BalanceMode = "send" | "PermissionDenied" | "Unsupported" | "NotImplemented" | "silent";
export type AccountGetMode = "ok" | "NotConnected" | "Rejected" | "hang";
export type StorageMode = "ok" | "Full" | "Unknown";

export type TopUpStatusWire =
  | { tag: "Detecting" }
  | { tag: "Claiming" }
  | { tag: "Claimed"; finalized: boolean }
  | { tag: "ClaimedPartially"; actualClaimed: string }
  | { tag: "NotClaimed" };

/** What the next host_payment_top_up answers. `times` defaults to 1; `accept` is the default after. */
export type TopUpAnswer =
  | "accept"
  | "AlreadyExists"
  | "SourceBusy"
  | "InvalidSource"
  | { Unknown: string }
  | "hang" // never answer (bridge dropped)
  // TrUAPI only — CallErrors codec 1 has no word for:
  | { callError: "Unsupported" } // a core that does not serve the V2 top-up (before 0.29)
  | { callError: "HostFailure"; reason: string }; // the host took the registration, the answer was lost

/** Status script run after an accepted registration. `manual` = only the spec emits. */
export type TopUpScript = "manual" | Array<{ status: TopUpStatusWire; afterMs: number }>;

export interface TopUpRecord {
  idHex: Hex;
  amount: string;
  into: number | null;
  source: { tag: "Coins"; keys: Hex[] } | { tag: "PrivateKey"; key: Hex } | { tag: "ProductAccount"; index: unknown };
  answer: string; // what the host answered
  statuses: TopUpStatusWire[]; // emitted so far
  terminal: boolean;
  at: number;
}

export type HostEvent =
  | { type: "connection"; status: string }
  | { type: "accountGet"; productId: string; index: string; publicKey?: Hex }
  | { type: "storageWrite"; key: string }
  | { type: "statementSubscribe"; filter: "MatchAll" | "MatchAny"; topics: Hex[] }
  | { type: "statementUnsubscribe"; topics: Hex[] }
  | { type: "storageWriteRejected"; key: string; mode: StorageMode }
  | { type: "resourceAllocation"; resources: string[] }
  | { type: "preimageLookup"; key: Hex; found: boolean }
  | { type: "statementSubmit"; topics: Hex[] }
  | { type: "balanceSubscribe" }
  | { type: "topUp"; record: TopUpRecord }
  | { type: "topUpStatusSubscribe"; idHex: Hex; known: boolean }
  | { type: "topUpStatusUnsubscribe"; idHex: Hex }
  | { type: "entropy"; keyHex: Hex }
  | { type: "permission"; tag: string; granted: boolean }
  | { type: "devicePermission"; request: string; granted: boolean }
  | { type: "navigate"; url: string }
  | { type: "preimageSubmit"; key: Hex }
  | { type: "productLoad"; generation: number }
  /** TrUAPI only: the product asked the host to sign the person in. */
  | { type: "loginRequest"; answer: LoginAnswer }
  /** TrUAPI only: a call the test host does not serve, or a frame it could not read. Fails the test. */
  | { type: "truapiProtocol"; problem: "unhandled" | "undecodable" | "unknownMethod"; detail: string }
  /** TrUAPI only: the host dropped its connection to the product (host.resetConnection). */
  | { type: "connectionReset" };

/**
 * What the terminal says when a browser host (`truapi-web`, as dot.li) has no
 * payments: its core cannot serve them yet, so the phone copy would mislead.
 */
export const WEB_HOST_NO_PAYMENTS =
  "Coin payments don't work in the browser yet. Open Terminal in the Polkadot app on your phone to take payments.";

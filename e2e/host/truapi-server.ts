// The host half of the TrUAPI wire, for the test host's TrUAPI runtime.
//
// The product's own client (@parity/product-sdk-host over @parity/truapi)
// encodes every frame and hands it to the `__HOST_API_TRANSPORT__` the host
// injected; this decodes those frames with the very codecs the client uses
// (./truapi-wire.gen.ts, generated from @parity/truapi's wire table), hands
// each call to a handler, and encodes the answer in the version the product
// asked in. Requests get one response (leg 1); subscriptions get items
// (leg 1) and end with an interrupt (leg 2: Ok for a clean end, Err for a
// typed reason). A product's stop (leg 3) closes the subscription.
//
// Frames from a document the product has since replaced are dropped, and
// that document's subscriptions closed, the way a phone host drops a webview
// that reloaded.
import { decodeWireMessage, encodeWireMessage } from "@parity/truapi";
import * as S from "@parity/truapi/scale";
import { TRUAPI_VERSION, WIRE, type WireEntry } from "./truapi-wire.gen";

const MESSAGE_REQUEST = 0;
const MESSAGE_RESPONSE = 1;
const MESSAGE_INTERRUPT = 2;
const MESSAGE_STOP = 3;
const MESSAGE_CANCEL = 4;

/** What a call answers: the Ok value, or a `CallError` (`{ Domain: … }` for the method's own error). */
export type CallOutcome =
  | { ok: unknown }
  | { domain: unknown }
  | { callError: "Denied" | "Unsupported" | "Cancelled" }
  | { callError: "HostFailure" | "MalformedFrame"; reason: string };

export interface SubscriptionSink {
  send(item: unknown): void;
  /** End cleanly (`undefined`) or with a domain error / call error. */
  end(outcome?: Exclude<CallOutcome, { ok: unknown }>): void;
  readonly closed: boolean;
}

export type RequestHandler = (value: any, version: string) => CallOutcome | Promise<CallOutcome>;
export type SubscriptionHandler = (value: any, sink: SubscriptionSink, version: string) => void | (() => void);

export interface TruApiServer {
  handle(name: string, handler: RequestHandler): void;
  subscribe(name: string, handler: SubscriptionHandler): void;
  /** A frame from the product document `doc`. */
  receive(doc: string, frame: Uint8Array): void;
  /** The product document `doc` opened its channel: earlier documents are gone. */
  open(doc: string): void;
  /** Close every live subscription (the host's side of a connection reset). */
  dropAll(): void;
  liveSubscriptions(): number;
}

export function createTruApiServer(opts: {
  /** Deliver a frame to the product document `doc`. */
  send: (doc: string, frame: Uint8Array) => void;
  /** Every call the product made, for the specs' event log. */
  onCall?: (name: string, kind: "request" | "subscribe" | "stop" | "unhandled") => void;
  /** A frame the server could not read. */
  onProtocolError?: (problem: "undecodable" | "unknownMethod", detail: string) => void;
}): TruApiServer {
  const byId = new Map<number, WireEntry>(WIRE.map((e) => [e.trait * 256 + e.method, e]));
  const requests = new Map<string, RequestHandler>();
  const subscriptions = new Map<string, SubscriptionHandler>();
  // live subscriptions: `${doc}/${requestId}` → teardown
  const live = new Map<string, { doc: string; close: () => void }>();
  let currentDoc: string | null = null;

  const frame = (entry: WireEntry, doc: string, requestId: string, messageType: number, value: Uint8Array) => {
    // Nothing reaches a document that has gone: a phone host drops the old webview.
    if (doc !== currentDoc) return;
    const bytes = encodeWireMessage({
      requestId,
      payload: { traitId: entry.trait, methodId: entry.method, messageType, value },
    });
    if (bytes.isErr()) throw bytes.error;
    opts.send(doc, bytes.value);
  };

  const resultCodec = (ok: S.Codec<any>, entry: WireEntry) => S.Result(ok, S.CallError(entry.error ?? S._void));
  const errValue = (outcome: Exclude<CallOutcome, { ok: unknown }>, version: string) => {
    if ("domain" in outcome) return { tag: "Domain", value: { tag: version, value: outcome.domain } };
    if ("reason" in outcome) return { tag: outcome.callError, value: { reason: outcome.reason } };
    return { tag: outcome.callError, value: undefined };
  };

  function answer(entry: WireEntry, doc: string, requestId: string, version: string, outcome: CallOutcome) {
    const codec = resultCodec(entry.response ?? S._void, entry);
    const value =
      "ok" in outcome
        ? { success: true, value: entry.response && entry.response !== S._void ? { tag: version, value: outcome.ok } : undefined }
        : { success: false, value: errValue(outcome, version) };
    frame(entry, doc, requestId, MESSAGE_RESPONSE, codec.enc(value as never));
  }

  function startSubscription(entry: WireEntry, doc: string, requestId: string, version: string, value: unknown) {
    const key = `${doc}/${requestId}`;
    const handler = subscriptions.get(entry.name);
    const interrupt = (outcome?: Exclude<CallOutcome, { ok: unknown }>) => {
      const codec = resultCodec(S._void, entry);
      const v = outcome ? { success: false, value: errValue(outcome, version) } : { success: true, value: undefined };
      frame(entry, doc, requestId, MESSAGE_INTERRUPT, codec.enc(v as never));
    };
    if (!handler || !entry.item) {
      opts.onCall?.(entry.name, "unhandled");
      interrupt({ callError: "Unsupported" });
      return;
    }
    let closed = false;
    let teardown: void | (() => void) = undefined;
    const sink: SubscriptionSink = {
      send(item) {
        if (closed) return;
        frame(entry, doc, requestId, MESSAGE_RESPONSE, entry.item!.enc({ tag: version, value: item } as never));
      },
      end(outcome) {
        if (closed) return;
        closed = true;
        live.delete(key);
        interrupt(outcome);
        if (typeof teardown === "function") teardown();
      },
      get closed() {
        return closed;
      },
    };
    live.set(key, {
      doc,
      close: () => {
        if (closed) return;
        closed = true;
        live.delete(key);
        if (typeof teardown === "function") teardown();
      },
    });
    teardown = handler(value, sink, version);
    if (closed && typeof teardown === "function") teardown();
  }

  async function handleRequest(entry: WireEntry, doc: string, requestId: string, version: string, value: unknown) {
    const handler = requests.get(entry.name);
    if (!handler) {
      opts.onCall?.(entry.name, "unhandled");
      answer(entry, doc, requestId, version, { callError: "Unsupported" });
      return;
    }
    let outcome: CallOutcome;
    try {
      outcome = await handler(value, version);
    } catch (e) {
      outcome = { callError: "HostFailure", reason: `test host: ${(e as Error)?.message ?? e}` };
    }
    answer(entry, doc, requestId, version, outcome);
  }

  return {
    handle(name, handler) {
      if (!WIRE.some((e) => e.name === name)) throw new Error(`unknown TrUAPI method ${name} (truapi ${TRUAPI_VERSION})`);
      requests.set(name, handler);
    },
    subscribe(name, handler) {
      if (!WIRE.some((e) => e.name === name)) throw new Error(`unknown TrUAPI method ${name} (truapi ${TRUAPI_VERSION})`);
      subscriptions.set(name, handler);
    },
    open(doc) {
      if (doc === currentDoc) return;
      currentDoc = doc;
      for (const [, sub] of live) if (sub.doc !== doc) sub.close();
    },
    dropAll() {
      for (const [, sub] of [...live]) sub.close();
    },
    liveSubscriptions: () => live.size,
    receive(doc, bytes) {
      if (doc !== currentDoc) return;
      const decoded = decodeWireMessage(bytes);
      if (decoded.isErr()) {
        opts.onProtocolError?.("undecodable", String(decoded.error));
        return;
      }
      const { requestId, payload } = decoded.value;
      const entry = byId.get(payload.traitId * 256 + payload.methodId);
      if (!entry) {
        opts.onProtocolError?.("unknownMethod", `${payload.traitId}/${payload.methodId}`);
        return;
      }
      if (payload.messageType === MESSAGE_STOP || payload.messageType === MESSAGE_CANCEL) {
        opts.onCall?.(entry.name, "stop");
        live.get(`${doc}/${requestId}`)?.close();
        return;
      }
      if (payload.messageType !== MESSAGE_REQUEST) return;
      const request = entry.request.dec(payload.value) as { tag: string; value: unknown };
      if (entry.item) {
        opts.onCall?.(entry.name, "subscribe");
        startSubscription(entry, doc, requestId, request.tag, request.value);
      } else {
        opts.onCall?.(entry.name, "request");
        void handleRequest(entry, doc, requestId, request.tag, request.value);
      }
    },
  };
}

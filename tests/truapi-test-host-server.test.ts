// The e2e TrUAPI test host's wire half (e2e/host/truapi-server.ts): frames in
// and out with @parity/truapi's own codecs.
import { describe, expect, it, vi } from "vitest";
import { decodeWireMessage, encodeWireMessage } from "@parity/truapi";
import * as S from "@parity/truapi/scale";
import { createTruApiServer } from "../e2e/host/truapi-server";
import { WIRE } from "../e2e/host/truapi-wire.gen";

const entry = (name: string) => WIRE.find((e) => e.name === name)!;

function request(name: string, requestId: string, value: unknown, messageType = 0): Uint8Array {
  const e = entry(name);
  const bytes = encodeWireMessage({
    requestId,
    payload: { traitId: e.trait, methodId: e.method, messageType, value: messageType === 0 ? e.request.enc(value as never) : new Uint8Array() },
  });
  if (bytes.isErr()) throw bytes.error;
  return bytes.value;
}

function setup() {
  const sent: Array<{ doc: string; requestId: string; messageType: number; value: Uint8Array }> = [];
  const onCall = vi.fn();
  const server = createTruApiServer({
    send: (doc, frame) => {
      const d = decodeWireMessage(frame);
      if (d.isErr()) throw d.error;
      sent.push({ doc, requestId: d.value.requestId, messageType: d.value.payload.messageType, value: d.value.payload.value });
    },
    onCall,
  });
  return { server, sent, onCall };
}

const result = (name: string, ok: S.Codec<unknown>) => S.Result(ok, S.CallError(entry(name).error ?? S._void));

describe("TrUAPI test host server", () => {
  it("answers a request in the version it was asked in", async () => {
    const { server, sent } = setup();
    server.handle("SYSTEM_GET_PRODUCT_CONTEXT", () => ({ ok: { productId: "localhost:5199" } }));
    server.open("doc-a");
    server.receive("doc-a", request("SYSTEM_GET_PRODUCT_CONTEXT", "r1", { tag: "V1", value: undefined }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const decoded = result("SYSTEM_GET_PRODUCT_CONTEXT", entry("SYSTEM_GET_PRODUCT_CONTEXT").response!).dec(sent[0].value);
    expect(decoded).toEqual({ success: true, value: { tag: "V1", value: { productId: "localhost:5199" } } });
    expect(sent[0]).toMatchObject({ doc: "doc-a", requestId: "r1", messageType: 1 });
  });

  it("answers a method it does not serve Unsupported, and reports it", async () => {
    const { server, sent, onCall } = setup();
    server.open("doc-a");
    server.receive("doc-a", request("SYSTEM_GET_PRODUCT_CONTEXT", "r1", { tag: "V1", value: undefined }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const decoded = result("SYSTEM_GET_PRODUCT_CONTEXT", entry("SYSTEM_GET_PRODUCT_CONTEXT").response!).dec(sent[0].value);
    expect(decoded).toMatchObject({ success: false, value: { tag: "Unsupported" } });
    expect(onCall).toHaveBeenCalledWith("SYSTEM_GET_PRODUCT_CONTEXT", "unhandled");
  });

  it("streams items, ends on the product's stop, and drops a replaced document's streams and frames", () => {
    const { server, sent } = setup();
    const teardown = vi.fn();
    let push: ((v: unknown) => void) | null = null;
    server.subscribe("THEME_SUBSCRIBE", (_v, sink) => {
      push = (v) => sink.send(v);
      sink.send({ name: { tag: "Default" }, variant: "Light" });
      return teardown;
    });
    server.open("doc-a");
    server.receive("doc-a", request("THEME_SUBSCRIBE", "s1", { tag: "V1", value: undefined }));
    expect(sent).toHaveLength(1);
    expect(entry("THEME_SUBSCRIBE").item!.dec(sent[0].value)).toEqual({ tag: "V1", value: { name: { tag: "Default", value: undefined }, variant: "Light" } });
    expect(server.liveSubscriptions()).toBe(1);

    // A new document replaces it: the old stream closes, nothing reaches the old doc.
    server.open("doc-b");
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(server.liveSubscriptions()).toBe(0);
    push!({ name: { tag: "Default" }, variant: "Dark" });
    server.receive("doc-a", request("THEME_SUBSCRIBE", "s2", { tag: "V1", value: undefined }));
    expect(sent).toHaveLength(1);

    // The new document's stream, stopped by the product.
    server.receive("doc-b", request("THEME_SUBSCRIBE", "s3", { tag: "V1", value: undefined }));
    expect(server.liveSubscriptions()).toBe(1);
    server.receive("doc-b", request("THEME_SUBSCRIBE", "s3", undefined, 3));
    expect(server.liveSubscriptions()).toBe(0);
    expect(teardown).toHaveBeenCalledTimes(2);
  });
});

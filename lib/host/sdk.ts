"use client";

/**
 * The TrUAPI host client — `@parity/product-sdk-host`, which wraps
 * `@parity/truapi` and speaks the Polkadot app's Rust core.
 *
 * Why a second client at all. The wire has two incompatible envelopes and no
 * in-band negotiation between them:
 *
 *   codec 1  `@novasamatech/host-api` 0.12 — the native container that the
 *            release builds of the phone apps and Desktop still run.
 *   TrUAPI   the Rust core — the default in Android debug builds and iOS
 *            nightly, and on the dot.li web hosts (codec 1 dropped there in
 *            dotli-community #86, 2026-09-28). Core 0.16 spoke codec 2; the
 *            nightlies built from trinity-user-agents (core 0.23 on) speak
 *            codec 3.
 *
 * A codec-1 client gets no answer from a TrUAPI host and vice versa, so the
 * terminal has to carry both and pick one per launch. `awaitHostRuntime()`
 * makes that choice once (lib/host/detect.ts) and every host module follows it.
 *
 * Between TrUAPI versions (the SDK is 0.37, over `@parity/truapi` 0.33):
 *   - Cores from trinity #2193 on (core 0.32, nightlies from 2026-11-19)
 *     publish `window.__HOST_API_TRANSPORT__`, a frame channel the host keeps
 *     alive across reconnects. The SDK encodes its own frames over it.
 *   - Cores from #872 to #2193 publish `window.__HOST_API_CLIENT__`, which
 *     SDKs from 0.35 no longer adopt, and a legacy `__HOST_API_PORT__`, over
 *     which this SDK encodes its own frames. Those cores answer only the
 *     message versions they know: `payment.topUp` V2 needs core 0.29 and
 *     `signing.createTransaction` V2 core 0.30, and older cores answer them
 *     `Unsupported` (lib/host/payments.ts reads that as "no payments").
 *   - Web hosts (`@parity/truapi-host` `createIframeHost`, dot.li) publish
 *     nothing into the frame; they hand it a MessagePort in answer to
 *     `truapi-ready`. lib/host/detect.ts asks, and leaves the port in
 *     `__HOST_API_PORT__`, where the SDK's iframe provider adopts it.
 *   - Cores before #872 (0.16 and its era) publish neither, and cannot
 *     answer this SDK's codec-3 frames, so they are not supported.
 *
 * **Everything here is loaded lazily, and that is load-bearing.** Both
 * clients claim `window.__HOST_API_PORT__.onmessage` the moment their
 * transport module evaluates — the legacy wrapper does it at import time, in
 * `sandboxTransport`. Two live transports means the second silently eats the
 * first one's replies, which looks exactly like a host that stopped
 * answering. So neither client is imported at module scope anywhere: each
 * path awaits its own loader, and only the path in use ever evaluates.
 */

type HostSdk = typeof import("@parity/product-sdk-host");

let sdkPromise: Promise<HostSdk> | null = null;

/**
 * Load the SDK. Safe to call repeatedly — one module instance per session, so
 * one transport and one set of port handlers.
 */
export function loadHostSdk(): Promise<HostSdk> {
  sdkPromise ??= import("@parity/product-sdk-host");
  return sdkPromise;
}

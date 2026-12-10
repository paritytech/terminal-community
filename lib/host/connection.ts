"use client"

/**
 * The host connection — and the one place that knows the terminal speaks two
 * wire protocols.
 *
 * The Polkadot ecosystem has two incompatible envelopes and no negotiation
 * between them (see ./sdk.ts):
 *
 *   codec 1  `@novasamatech/host-api-wrapper` — the native container, still
 *            what the release builds of the phone apps and Desktop run.
 *   TrUAPI   `@parity/product-sdk-host` over the TrUAPI Rust core — the
 *            nightly phone builds and the dot.li web hosts. The SDK encodes
 *            its own frames over the channel the host injects, or over the
 *            port a web host hands the frame (see ./sdk.ts, ./detect.ts).
 *
 * Everything above this module asks for `getAccountsPort()` and gets the same
 * shape either way. Which client backs it is decided once per launch by
 * `awaitHostRuntime()` (./detect.ts).
 *
 * **Both clients are imported lazily and only one ever loads.** Each claims
 * `window.__HOST_API_PORT__.onmessage` when its transport module evaluates —
 * the legacy wrapper does it at import time — so a static import of the
 * unused one would quietly steal the other's replies. That is why nothing
 * here is imported at the top of the file.
 */

import type { AccountsProvider } from "@parity/product-sdk-host"
import { awaitHostRuntime, isInHost } from "./detect"
import { followAcrossInterrupts } from "./resubscribe"
import { loadHostSdk } from "./sdk"

/**
 * An account's signer: a polkadot-api v3 `TxCreator` with the standard
 * extensions and nonce filled in, plus `publicKey` and `signBytes` — what
 * `tx.createSubmitAndWatch(creator)` takes. Both codecs hand one back.
 */
export type HostTxCreator = ReturnType<AccountsProvider["getProductAccountSigner"]>

/** A product-derived account, in the shape both clients agree on. */
export interface HostProductAccount {
  publicKey: Uint8Array
  dotNsIdentifier: string
  derivationIndex: number
}

/** How a sign-in request ended. */
export type HostLoginOutcome =
  /** The host signed the person in just now. */
  | "connected"
  /** They were signed in already: nothing changed at the host. */
  | "already-connected"
  | "rejected"
  | "unsupported"
  | "failed"

/** A legacy wallet account, where the host still offers them. */
export interface HostLegacyAccount {
  publicKey: Uint8Array
  name?: string
}

/**
 * What the app needs from a host's accounts surface, normalised across the
 * two clients. Every method resolves rather than throwing: a host that
 * refuses is a state to render, not an exception to chase.
 */
export interface HostAccountsPort {
  readonly codec: 1 | 2
  /**
   * The product id the host runs this frame under, when the host can say
   * (TrUAPI `system.getProductContext`); `null` when it cannot. A TrUAPI core
   * derives the product's own accounts only under that id: anything else is
   * another product's, or not an id at all (dot.li's `terminal.app.paseo.li`).
   */
  productId(): Promise<string | null>
  getProductAccount(identifier: string, derivationIndex: number): Promise<HostProductAccount | null>
  getProductAccountSigner(account: HostProductAccount): HostTxCreator
  /**
   * Ask the host to sign the person in (TrUAPI `account.requestLogin`: dot.li
   * opens its pairing flow). `unsupported` where the host offers no such call.
   */
  requestLogin(): Promise<HostLoginOutcome>
  getLegacyAccounts(): Promise<HostLegacyAccount[]>
  getLegacyAccountSigner(account: HostLegacyAccount): HostTxCreator | null
  /** Fires with the host's connection state; returns an unsubscribe. */
  subscribeConnectionStatus(onStatus: (connected: boolean) => void): () => void
}

let portPromise: Promise<HostAccountsPort | null> | null = null

/** Build the codec-2 port over `@parity/product-sdk-host`. */
async function createTruApiPort(): Promise<HostAccountsPort | null> {
  const sdk = await loadHostSdk()
  const accounts = await sdk.getAccountsProvider()
  if (!accounts) return null

  let productIdPromise: Promise<string | null> | null = null

  return {
    codec: 2,
    productId() {
      // An answer is kept for the launch; a miss is not, so one slow answer
      // does not send every later lookup to the frame's host.
      productIdPromise ??= askProductId(sdk).then((id) => {
        if (id === null) productIdPromise = null
        return id
      })
      return productIdPromise
    },
    async getProductAccount(identifier, derivationIndex) {
      return accounts.getProductAccount(identifier, derivationIndex).match(
        (account) => ({
          publicKey: account.publicKey,
          dotNsIdentifier: identifier,
          derivationIndex,
        }),
        (error) => {
          console.warn("[Host] getProductAccount refused:", JSON.stringify(error))
          return null
        },
      )
    },
    getProductAccountSigner(account) {
      return accounts.getProductAccountSigner({
        dotNsIdentifier: account.dotNsIdentifier,
        derivationIndex: account.derivationIndex,
        publicKey: account.publicKey,
      })
    },
    async requestLogin() {
      return accounts.requestLogin("Connect your Polkadot account to use Terminal").match(
        (answer): HostLoginOutcome =>
          answer === "Rejected" ? "rejected" : answer === "AlreadyConnected" ? "already-connected" : "connected",
        (error): HostLoginOutcome => {
          console.warn("[Host] requestLogin failed:", JSON.stringify(error))
          return "failed"
        },
      )
    },
    async getLegacyAccounts() {
      return accounts.getLegacyAccounts().match(
        (list) => list.map((a) => ({ publicKey: a.publicKey, name: a.name ?? undefined })),
        () => [],
      )
    },
    getLegacyAccountSigner(account) {
      try {
        return accounts.getLegacyAccountSigner({ publicKey: account.publicKey, name: account.name })
      } catch {
        return null
      }
    },
    subscribeConnectionStatus(onStatus) {
      // Reopened after a connection reset, so the account state follows the
      // host again instead of freezing at its last value.
      return followAcrossInterrupts<unknown>(
        (deliver) => accounts.subscribeAccountConnectionStatus(deliver),
        (status) => onStatus(String(status).toLowerCase() === "connected"),
        { label: "Host" },
        (error) => console.warn("[Host] account status unavailable:", error),
      )
    },
  }
}

const PRODUCT_CONTEXT_TIMEOUT_MS = 5000

/**
 * Ask a TrUAPI core which product id it runs this frame under (core ≥ truapi
 * #504, 2026-08-26). `null` when it cannot say: older cores answer
 * `Unsupported`, and the caller falls back to the frame's own host.
 */
async function askProductId(sdk: Awaited<ReturnType<typeof loadHostSdk>>): Promise<string | null> {
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const api = await sdk.getTruApi()
    if (!api) return null
    const answer = api.system.getProductContext({ signal: abort.signal }).match(
      (context) => context.productId as string,
      (error) => {
        console.warn("[Host] product context unavailable:", JSON.stringify(error))
        return null
      },
    )
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        abort.abort()
        console.warn(`[Host] product context: no answer in ${PRODUCT_CONTEXT_TIMEOUT_MS} ms`)
        resolve(null)
      }, PRODUCT_CONTEXT_TIMEOUT_MS)
    })
    const productId = await Promise.race([answer, timeout])
    if (productId) console.log(`[Host] Product id: ${productId}`)
    return productId || null
  } catch (error) {
    console.warn("[Host] product context failed:", error instanceof Error ? error.message : error)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Build the codec-1 port over `@novasamatech/host-api-wrapper`. */
async function createLegacyPort(): Promise<HostAccountsPort | null> {
  const { sandboxProvider, sandboxTransport, createAccountsProvider } = await import(
    "@novasamatech/host-api-wrapper"
  )
  if (!sandboxProvider.isCorrectEnvironment()) {
    console.log("[Host] Not in correct environment")
    return null
  }
  // The environment check only says "framed or a webview". Whether anyone
  // speaks codec 1 on the other side is the handshake's answer: without it
  // every request fails with "Polkadot host is not ready", which used to
  // surface as an empty account list. Requests await the same latched
  // handshake, so a working host waits no longer for this.
  if (!(await sandboxTransport.isReady())) {
    console.warn("[Host] codec-1 handshake got no answer — this host does not speak codec 1")
    return null
  }
  const provider = createAccountsProvider(sandboxTransport) as unknown as {
    getProductAccount?: (id: string, index: number) => { match: <T>(ok: (v: { publicKey: Uint8Array }) => T, err: (e: unknown) => T) => Promise<T> }
    getProductAccountSigner?: (account: unknown, slot: string) => Pick<HostTxCreator, "signBytes">
    getLegacyAccounts?: () => { match: <T>(ok: (v: Array<{ publicKey: Uint8Array; name?: string }>) => T, err: (e: unknown) => T) => Promise<T> }
    getLegacyAccountSigner?: (account: unknown) => HostTxCreator
    subscribeAccountConnectionStatus: (cb: (s: string) => void) => { unsubscribe: () => void }
  }
  const { createProductAccountTxCreator } = await import("./product-signer")

  return {
    codec: 1,
    async productId() {
      return null
    },
    async requestLogin() {
      return "unsupported"
    },
    async getProductAccount(identifier, derivationIndex) {
      if (typeof provider.getProductAccount !== "function") return null
      return provider.getProductAccount(identifier, derivationIndex).match(
        (account) => ({ publicKey: account.publicKey, dotNsIdentifier: identifier, derivationIndex }),
        (error) => {
          console.warn("[Host] getProductAccount refused:", JSON.stringify(error))
          return null
        },
      )
    },
    getProductAccountSigner(account) {
      // The wrapper's creator sends a `txExtVersion` the runtime rejects
      // (./product-signer); only its byte signing is kept.
      const { signBytes } = provider.getProductAccountSigner!(account, "createTransaction")
      return createProductAccountTxCreator(account, (data) => signBytes(data))
    },
    async getLegacyAccounts() {
      if (typeof provider.getLegacyAccounts !== "function") return []
      return provider.getLegacyAccounts().match(
        (list) => list.map((a) => ({ publicKey: a.publicKey, name: a.name ?? undefined })),
        () => [],
      )
    },
    getLegacyAccountSigner(account) {
      if (typeof provider.getLegacyAccountSigner !== "function") return null
      return provider.getLegacyAccountSigner({
        dotNsIdentifier: "",
        derivationIndex: 0,
        publicKey: account.publicKey,
      })
    },
    subscribeConnectionStatus(onStatus) {
      const sub = provider.subscribeAccountConnectionStatus((status) =>
        onStatus(String(status).toLowerCase() === "connected"),
      )
      return () => sub.unsubscribe()
    },
  }
}

/**
 * The accounts port for this launch, or `null` outside a host. One instance
 * per session — the underlying transport must not be built twice.
 */
export function getAccountsPort(): Promise<HostAccountsPort | null> {
  portPromise ??= (async () => {
    if (!isInHost()) return null
    // Which runtime is live can still be unknown at this point — Android can
    // register the TrUAPI bootstrap after the page's own scripts. Waiting is
    // the difference between picking the right client and spending ten
    // seconds on a handshake the other one will never answer.
    const runtime = await awaitHostRuntime()
    console.log(`[Host] Runtime: ${runtime}`)
    const port = runtime === "truapi" ? await createTruApiPort() : await createLegacyPort()
    if (port) {
      console.log(`[Host] Transport ready (codec ${port.codec})`)
      // Diagnostics only, off the connection path: which build this is.
      void import("./identity").then((m) => m.logHostIdentity()).catch(() => {})
    }
    return port
  })().catch((error) => {
    console.log(`[Host] Connection error: ${error?.message || error}`)
    return null
  })
  return portPromise
}

export async function connectToHost(): Promise<boolean> {
  return (await getAccountsPort()) !== null
}

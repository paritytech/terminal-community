/**
 * Host account management
 *
 * Two paths:
 *
 *  1. **Product account** (`getProductAccount(identifier, 0)`) — preferred.
 *     Polkadot Desktop ≥ 0.7.5 (commit 835a3a9) accepts both `.dot` domains
 *     and `localhost:PORT` identifiers, so this works in both prod and dev.
 *     Signing goes through the `createTransaction` host slot. On codec 1 the
 *     creator is the SDK's (lib/host/product-signer.ts), so the `txExtVersion`
 *     it sends is one the runtime actually lists — the wrapper's own choice is
 *     rejected by Polkadot App ≥ PR #1004.
 *
 *  2. **Legacy account** (`getLegacyAccounts`) — kept as fallback for hosts
 *     that don't yet ship the localhost-identifier feature, or 0.6.x hosts.
 *     The legacy `signPayloadWithLegacyAccount` slot is still flagged as a
 *     stub in the desktop integration (TODO comment), so signing through it
 *     does not reliably reach the phone.
 */

"use client"

import { AccountId } from "polkadot-api"
import type { Account } from "@/lib/web3/types/web3"
import { WalletProviderType } from "@/lib/web3/types/web3"
import { getAccountsPort, type HostAccountsPort, type HostLoginOutcome, type HostTxCreator } from "./connection"
import { onTruApiWebHost } from "./detect"

export interface HostAccount extends Account {
  /** Signs this account's transactions: pass it to `tx.createSubmitAndWatch`. */
  txCreator: HostTxCreator
  publicKey: Uint8Array
}

const accountIdCodec = AccountId()

// RFC-0022 product accounts: on Polkadot Desktop the first request opens the
// "Setting up product accounts" dialog and round-trips to the paired phone
// over SSO, so the host legitimately takes well over the old 5s. Android
// answers from the local subtree in well under a second.
const PRODUCT_ACCOUNT_TIMEOUT_MS = 60_000

/**
 * The identifier the host scopes our product by.
 *
 * A TrUAPI host says which id it runs the frame under
 * (`system.getProductContext`), and only that id gets the product's own
 * accounts — on dot.li the frame's host (`terminal.app.paseo.li`) is not a
 * product id at all, the core knows it as `terminal.paseo`. Codec-1 hosts
 * cannot say, and scope by the dotNS hostname or `localhost:PORT` the frame
 * loads from, which is `window.location.host` — what `parseLocalhostUrl` /
 * `parseDotNsUrl` produce on the desktop side.
 */
async function getProductIdentifier(port: HostAccountsPort): Promise<string | null> {
  const fromHost = await port.productId().catch(() => null)
  if (fromHost) return fromHost
  if (typeof window === "undefined") return null
  return window.location.host || null
}

/** Race a promise against a timeout */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    ),
  ])
}

/**
 * Try the product-account path: accountsProvider.getProductAccount(identifier, 0).
 * Returns a single derived account whose signer goes through the host's
 * non-legacy `signPayload` slot.
 */
async function tryProductAccount(): Promise<HostAccount[] | null> {
  const port = await getAccountsPort()
  if (!port) return null

  const identifier = await getProductIdentifier(port)
  if (!identifier) return null

  try {
    console.log(`[Host Accounts] getProductAccount("${identifier}", 0) over codec ${port.codec}...`)
    const account = await withTimeout(
      port.getProductAccount(identifier, 0),
      PRODUCT_ACCOUNT_TIMEOUT_MS,
      "getProductAccount",
    )
    if (!account) return null

    const address = accountIdCodec.dec(account.publicKey)
    console.log(`[Host Accounts] Product account: ${address} (identifier=${identifier})`)
    return [
      {
        name: `T3rminal merchant`,
        address,
        provider: WalletProviderType.HostAPI,
        txCreator: port.getProductAccountSigner(account),
        publicKey: account.publicKey,
      },
    ] satisfies HostAccount[]
  } catch (e: any) {
    console.warn("[Host Accounts] getProductAccount failed:", e?.message || e)
    return null
  }
}
/**
 * Try the 0.7.x path: accountsProvider.getLegacyAccounts()
 */
async function tryLegacyAccounts(): Promise<HostAccount[] | null> {
  const port = await getAccountsPort()
  if (!port) return null

  try {
    console.log("[Host Accounts] Trying getLegacyAccounts...")
    const accounts = await withTimeout(port.getLegacyAccounts(), 5000, "getLegacyAccounts")
    if (accounts.length === 0) {
      console.log("[Host Accounts] getLegacyAccounts returned empty")
      return [] as HostAccount[]
    }
    console.log(`[Host Accounts] Got ${accounts.length} legacy account(s)`)
    return accounts.flatMap((acc) => {
      const signer = port.getLegacyAccountSigner(acc)
      if (!signer) return []
      const address = accountIdCodec.dec(acc.publicKey)
      console.log(`[Host Accounts] Account: ${acc.name || "unnamed"} ${address}`)
      return [
        {
          name: acc.name || "Host Account",
          address,
          provider: WalletProviderType.HostAPI,
          txCreator: signer,
          publicKey: acc.publicKey,
        },
      ]
    })
  } catch (e: any) {
    console.warn("[Host Accounts] getLegacyAccounts failed:", e?.message || e)
    return null
  }
}
let accountsInFlight: Promise<HostAccount[]> | null = null

/**
 * The host's accounts for this product. One request at a time: callers that
 * ask while one is out share its answer, so a sign-in that both the account
 * status and the Connect button react to asks the host — and the person, who
 * may have to confirm it — once.
 */
export function getHostAccounts(): Promise<HostAccount[]> {
  accountsInFlight ??= fetchHostAccounts().finally(() => {
    accountsInFlight = null
  })
  return accountsInFlight
}

async function fetchHostAccounts(): Promise<HostAccount[]> {
  // Product account is the only signing path that goes end-to-end on the
  // current host-api 0.8.x protocol (Polkadot Desktop ≥0.7.5 + Android v2).
  // The legacy `signPayloadWithLegacyAccount` slot is an explicit stub that
  // rejects every request not derived from the product account, so legacy
  // accounts are returned only for UI display (e.g. Coinage receive address).
  const productResult = await tryProductAccount()
  if (productResult !== null && productResult.length > 0) return productResult
  return (await tryLegacyAccounts()) ?? []
}

/**
 * Whether the card can offer a sign-in: only a browser host (dot.li) opens
 * one. On a phone the core is the signing host, whose `requestLogin` never
 * signs anyone in — the session belongs to the app itself.
 */
export function canRequestHostLogin(): boolean {
  return onTruApiWebHost()
}

/** Ask the host to sign the person in to their Polkadot account. */
export async function requestHostLogin(): Promise<HostLoginOutcome> {
  const port = await getAccountsPort()
  if (!port) return "unsupported"
  console.log("[Host Accounts] Asking the host to sign in…")
  const outcome = await port.requestLogin()
  console.log(`[Host Accounts] Sign-in ${outcome}`)
  return outcome
}

/**
 * Follow the host's account status. Only a change is acted on: a TrUAPI core
 * reports the current status as soon as anyone subscribes, and asking for the
 * account again on that would bring back a confirmation the person may just
 * have declined. A connect fetches the accounts again; a disconnect reports
 * none. A first status of "disconnected" is reported too — it asks nothing of
 * the person, and tells a launch that restored an account that the session
 * behind it is gone.
 */
export function subscribeHostAccounts(
  onAccountsChanged: (accounts: HostAccount[]) => void
): () => void {
  let stop = () => {}
  let cancelled = false
  let last: boolean | undefined

  void getAccountsPort().then((port) => {
    if (!port || cancelled) return
    stop = port.subscribeConnectionStatus(async (isConnected) => {
      if (isConnected === last) return
      const first = last === undefined
      last = isConnected
      if (!isConnected) {
        onAccountsChanged([])
        return
      }
      if (first) return
      const accounts = await getHostAccounts()
      if (!cancelled && last === true) onAccountsChanged(accounts)
    })
  })

  return () => {
    cancelled = true
    stop()
  }
}

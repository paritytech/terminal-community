"use client"

import { useWeb3Store } from "@/lib/web3/store/use-web3-store"
import { WalletProviderStatus, WalletProviderType } from "@/lib/web3/types/web3"
import { canRequestHostLogin, getHostAccounts, type HostAccount } from "@/lib/host/accounts"

/**
 * What the host's answer means for the terminal, in one place: the auto-connect
 * flow (lib/web3/components/providers/web3-provider.tsx) and the failure
 * card's Connect button (components/host-connection-status.tsx) both land here.
 */

/** The host gave an account: the terminal runs on it. */
export function applyHostAccount(acc: HostAccount): void {
  const store = useWeb3Store.getState()
  const wasConnected = store.hostConnection.status === "connected"
  if (!wasConnected || store.account?.address !== acc.address) {
    console.log("[HostAutoConnect] Connected:", acc.name, acc.address)
  }
  store.setAccount({ name: acc.name, address: acc.address, provider: WalletProviderType.HostAPI })
  if (!wasConnected) {
    store.setStatus(WalletProviderType.HostAPI, WalletProviderStatus.Connected)
    store.setHostConnection({ status: "connected" })
  }
}

/**
 * The host has no account for the terminal (signed out, or the person
 * declined). Any account a previous launch left behind goes with it, so the
 * screens show the card that lets them connect.
 */
export function showNoHostAccount(): void {
  const store = useWeb3Store.getState()
  if (store.account?.provider === WalletProviderType.HostAPI) {
    console.log("[HostAutoConnect] The host has no account any more — signed out")
    store.setAccount(null)
    store.setStatus(WalletProviderType.HostAPI, WalletProviderStatus.Disconnected)
  }
  store.setHostConnection({ status: "failed", reason: "no-accounts", canSignIn: canRequestHostLogin() })
}

/** Ask the host for the account again and apply the answer. True when there is one. */
export async function refreshHostAccount(): Promise<boolean> {
  const accounts = await getHostAccounts()
  if (accounts.length > 0) {
    applyHostAccount(accounts[0])
    return true
  }
  return false
}

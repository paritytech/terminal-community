"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useState, useEffect } from "react"
import { useWeb3Store } from "@/lib/web3/store/use-web3-store"
import { awaitHostRuntime, isInHost } from "@/lib/host/detect"
import { connectToHost } from "@/lib/host/connection"
import { canRequestHostLogin, getHostAccounts, subscribeHostAccounts, type HostAccount } from "@/lib/host/accounts"
import type { HostConnectionState } from "@/lib/host/connection-status"
import { WalletProviderType, WalletProviderStatus } from "@/lib/web3/types/web3"

/**
 * Auto-connects to host wallet when running inside Polkadot Desktop / dot.li /
 * the Polkadot phone app. T3rminal has no other connection path — outside a
 * host container the app stays unauthenticated.
 *
 * Every outcome is written to `hostConnection` in the web3 store so the
 * splash (app/page.tsx) and the shell screens can show *why* no Polkadot
 * account is connected (components/host-connection-status.tsx) instead of a
 * "Connecting…" hint that never resolves.
 *
 * A host that answered but gave no account is one the person has not signed
 * in to yet (dot.li in a fresh browser). The flow keeps following the host's
 * account status, so signing in — through the host's own UI or the card's
 * Connect button — connects the terminal without a reload.
 */
function HostAutoConnect() {
  const { setAccount, setStatus, account } = useWeb3Store()

  useEffect(() => {
    const setHostConnection = (state: HostConnectionState) =>
      useWeb3Store.getState().setHostConnection(state)

    if (account?.provider === WalletProviderType.HostAPI) {
      setHostConnection({ status: "connected" })
      return
    }

    let unsubscribe = () => {}

    const applyAccount = (acc: HostAccount) => {
      const connected = useWeb3Store.getState().hostConnection.status === "connected"
      if (!connected) console.log("[HostAutoConnect] Connected:", acc.name, acc.address)
      setAccount({
        name: acc.name,
        address: acc.address,
        provider: WalletProviderType.HostAPI,
      })
      if (!connected) {
        setStatus(WalletProviderType.HostAPI, WalletProviderStatus.Connected)
        setHostConnection({ status: "connected" })
      }
    }

    const autoConnect = async () => {
      setHostConnection({ status: "connecting" })

      // Not `isInHost()` on its own: the host's bootstrap can land after the
      // page's own scripts (Android registers it once the TrUAPI execution
      // opens), so a launch that asked too early would call a real host a
      // plain browser tab. Waiting for the runtime to identify itself settles
      // both questions at once — and resolves immediately when either
      // container is already there.
      const runtime = await awaitHostRuntime()
      if (!isInHost()) {
        console.log("[HostAutoConnect] No host container — staying unauthenticated")
        setHostConnection({ status: "failed", reason: "not-in-host" })
        return
      }
      console.log(`[HostAutoConnect] Host detected, runtime: ${runtime} — connecting…`)

      try {
        const connected = await connectToHost()
        if (!connected) {
          console.log("[HostAutoConnect] Failed to connect to host")
          setHostConnection({ status: "failed", reason: "environment" })
          return
        }

        const accounts = await getHostAccounts()
        if (accounts.length === 0) {
          console.log("[HostAutoConnect] No accounts from host")
          const canSignIn = await canRequestHostLogin()
          setHostConnection({ status: "failed", reason: "no-accounts", canSignIn })
        } else {
          applyAccount(accounts[0])
        }

        // Follow the host's account status either way: a sign-in after the
        // failure card connects the terminal, a switch updates the account.
        unsubscribe = subscribeHostAccounts((updated) => {
          if (updated.length > 0) applyAccount(updated[0])
        })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        console.warn("[HostAutoConnect] Connection failed:", detail)
        setHostConnection({ status: "failed", reason: "error", detail })
      }
    }

    autoConnect()

    return () => unsubscribe()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return null
}

export function Web3Provider({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { staleTime: 60 * 1000, refetchOnWindowFocus: false },
        },
      })
  )

  return (
    <QueryClientProvider client={queryClient}>
      <HostAutoConnect />
      {children}
    </QueryClientProvider>
  )
}

"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useState, useEffect } from "react"
import { useWeb3Store } from "@/lib/web3/store/use-web3-store"
import { awaitHostRuntime, isInHost, onTruApiWebHost } from "@/lib/host/detect"
import { connectToHost } from "@/lib/host/connection"
import { getHostAccounts, subscribeHostAccounts } from "@/lib/host/accounts"
import type { HostConnectionState } from "@/lib/host/connection-status"
import { WalletProviderType } from "@/lib/web3/types/web3"
import { applyHostAccount, showNoHostAccount } from "@/lib/web3/host-account"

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
 * The host's account status is followed for the rest of the launch
 * (lib/host/accounts.ts acts only on a change), so signing in after the
 * failure card — through the host's own UI or the card's Connect button —
 * connects the terminal without a reload. Signing out is acted on only on a
 * browser host (dot.li), whose core broadcasts its session: there a session
 * can end while the terminal keeps the account a previous launch stored.
 * Phones keep the account they had, as before.
 */
function HostAutoConnect() {
  const { account } = useWeb3Store()

  useEffect(() => {
    const setHostConnection = (state: HostConnectionState) =>
      useWeb3Store.getState().setHostConnection(state)

    let unsubscribe = () => {}
    let cancelled = false

    const follow = () => {
      if (cancelled) return
      unsubscribe = subscribeHostAccounts((updated) => {
        if (updated.length > 0) applyHostAccount(updated[0])
        else if (onTruApiWebHost()) showNoHostAccount()
      })
    }

    if (account?.provider === WalletProviderType.HostAPI) {
      setHostConnection({ status: "connected" })
      // A stored account on a browser host may have outlived its session.
      void (async () => {
        await awaitHostRuntime()
        if (cancelled || !onTruApiWebHost()) return
        if (await connectToHost()) follow()
      })()
      return () => {
        cancelled = true
        unsubscribe()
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
          showNoHostAccount()
        } else {
          applyHostAccount(accounts[0])
        }
        follow()
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        console.warn("[HostAutoConnect] Connection failed:", detail)
        setHostConnection({ status: "failed", reason: "error", detail })
      }
    }

    autoConnect()

    return () => {
      cancelled = true
      unsubscribe()
    }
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

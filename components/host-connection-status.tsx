"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useWeb3Store } from "@/lib/web3/store/use-web3-store";
import { describeHostConnectionFailure } from "@/lib/host/connection-status";
import { requestHostLogin } from "@/lib/host/accounts";

const SLOW_CONNECT_MS = 15_000;

interface HostConnectionHintProps {
  /** `caption` for the splash, `body` for the shell screens' "Welcome" state. */
  size?: "caption" | "body";
}

/**
 * What to show while no Polkadot account is connected yet. Reads the
 * auto-connect outcome from the web3 store: a quiet "Connecting…" while it
 * runs (with a nudge once it drags), and a titled failure card with a Retry
 * once it fails — the reason is the part the person can act on (see
 * lib/host/connection-status.ts). Where the host can open its own sign-in
 * (TrUAPI, dot.li), the card leads with a Connect button; a successful
 * sign-in connects the terminal through the auto-connect flow's account
 * subscription, so the card simply goes away.
 */
export function HostConnectionHint({ size = "body" }: HostConnectionHintProps) {
  const hostConnection = useWeb3Store((state) => state.hostConnection);
  const [slow, setSlow] = useState(false);
  const [signIn, setSignIn] = useState<"idle" | "asking" | "rejected" | "failed">("idle");

  const connecting = hostConnection.status === "idle" || hostConnection.status === "connecting";

  // Arm the "taking longer than usual" nudge only while a connect is in
  // flight; the timer callback is the only place that flips it.
  useEffect(() => {
    if (!connecting) return;
    const timer = setTimeout(() => setSlow(true), SLOW_CONNECT_MS);
    return () => clearTimeout(timer);
  }, [connecting]);

  const textClass = size === "caption" ? "text-caption text-fg-tertiary" : "text-body-m text-fg-tertiary";

  if (hostConnection.status !== "failed") {
    return (
      <p className={textClass} data-testid="host-connection-pending">
        {connecting && slow
          ? "Still connecting… the Polkadot app is taking longer than usual."
          : "Connecting your Polkadot account…"}
      </p>
    );
  }

  const canSignIn = hostConnection.reason === "no-accounts" && hostConnection.canSignIn === true;
  const copy = describeHostConnectionFailure(hostConnection.reason, hostConnection.detail, { canSignIn });

  const connect = async () => {
    setSignIn("asking");
    const outcome = await requestHostLogin().catch(() => "failed" as const);
    // "connected": the account subscription takes it from here.
    setSignIn(outcome === "rejected" ? "rejected" : outcome === "connected" ? "idle" : "failed");
  };

  return (
    <div
      className="w-full max-w-sm rounded-container bg-surface-container p-4 text-left space-y-2"
      data-testid="host-connection-failed"
      data-reason={hostConnection.reason}
      role="alert"
    >
      <p className="text-label-l text-fg-primary">{copy.title}</p>
      <p className="text-body-s text-fg-secondary">{copy.body}</p>
      {copy.hint && <p className="text-caption text-fg-tertiary">{copy.hint}</p>}
      {signIn === "rejected" && (
        <p className="text-caption text-fg-tertiary" data-testid="host-sign-in-outcome">
          Sign-in was cancelled.
        </p>
      )}
      {signIn === "failed" && (
        <p className="text-caption text-fg-tertiary" data-testid="host-sign-in-outcome">
          Couldn&apos;t open the sign-in. Tap Retry and try again.
        </p>
      )}
      <div className="pt-1 flex gap-2">
        {canSignIn && (
          <Button
            size="sm"
            onClick={connect}
            disabled={signIn === "asking"}
            data-testid="btn-connect-polkadot-account"
          >
            {signIn === "asking" ? "Connecting…" : "Connect"}
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          onClick={() => window.location.reload()}
          data-testid="btn-retry-host-connection"
        >
          Retry
        </Button>
      </div>
    </div>
  );
}

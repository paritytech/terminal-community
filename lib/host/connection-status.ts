/**
 * Host connection status — what the auto-connect flow found out, so screens
 * can say *why* the terminal is not connected to a Polkadot account instead
 * of showing "Connecting…" forever.
 *
 * Pure data + copy; no React, no SDK imports. Written by `HostAutoConnect`
 * (lib/web3/components/providers/web3-provider.tsx), read through the web3
 * store (`useWeb3Store().hostConnection`) and rendered by
 * components/host-connection-status.tsx.
 *
 * The copy talks to the person in front of the screen: their Polkadot
 * account and the Polkadot app, never "host" or "merchant account".
 */

export type HostConnectionFailure =
  /** Not inside a Polkadot host container (plain browser tab). */
  | "not-in-host"
  /**
   * Inside a frame or webview, but nothing on the other side answered: the
   * SDK refused the environment, or the codec-1 handshake went unanswered.
   */
  | "environment"
  /** The host answered but gave no account: the person is not signed in. */
  | "no-accounts"
  /** Anything thrown along the way; `detail` carries the message. */
  | "error"

export type HostConnectionState =
  | { status: "idle" | "connecting" | "connected" }
  | {
      status: "failed"
      reason: HostConnectionFailure
      detail?: string
      /** The host can open its own sign-in (TrUAPI `requestLogin`). */
      canSignIn?: boolean
    }

export interface HostConnectionFailureCopy {
  title: string
  body: string
  /** What the person in front of the device can do about it. */
  hint?: string
}

export function describeHostConnectionFailure(
  reason: HostConnectionFailure,
  detail?: string,
  options: { canSignIn?: boolean } = {},
): HostConnectionFailureCopy {
  switch (reason) {
    case "not-in-host":
      return {
        title: "Open Terminal in the Polkadot app",
        body: "Terminal works with your Polkadot account, so it only runs inside the Polkadot app. Open it from there to connect.",
      }
    case "environment":
      return {
        title: "Couldn't reach the Polkadot app",
        body: "Terminal couldn't talk to the Polkadot app to connect your account. Tap Retry, or reopen the app and open Terminal again.",
      }
    case "no-accounts":
      return {
        title: "Connect your Polkadot account",
        body: options.canSignIn
          ? "Please connect your Polkadot account to use Terminal."
          : "Please connect your Polkadot account to use Terminal. Sign in with the Polkadot app, then tap Retry.",
      }
    case "error":
      return {
        title: "Couldn't connect your Polkadot account",
        body: detail?.trim() || "Unexpected error while connecting your Polkadot account.",
      }
  }
}

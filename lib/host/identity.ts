"use client"

/**
 * Which host — and which build of it — this launch runs in, for diagnostics.
 *
 * A merchant's "the claim never finished" can come from any of the host
 * builds in the field (release phones on codec 1, nightlies on TrUAPI with
 * cores of different ages, Desktop, dot.li), and each has its own ways to
 * stall. The log is only useful if it says which one it was. So once the
 * transport is up, this asks the host who it is, writes one `[Host] identity`
 * line, and puts the same answer in the header of every log export.
 *
 * Read-only and best-effort: a host that does not answer (older cores
 * answer `Unsupported`, a stuck one never answers) costs a three-second wait
 * off the main path and a note in the line, nothing else. Only TrUAPI hosts
 * are asked; on codec 1 the line carries the wire and environment alone.
 *
 * Like every host module, it loads only the client the launch already picked
 * (see ./connection.ts on why a second client must never load).
 */

import { setLogHeader } from "@/lib/debug/log-capture"

import { awaitHostRuntime, detectHostEnvironment, isInHost, truApiChannel, type HostEnvironment } from "./detect"
import { loadHostSdk } from "./sdk"

export interface HostIdentity {
  wire: "truapi" | "codec1" | "none"
  env: HostEnvironment
  /** TrUAPI only: which channel the core published, which dates the core. */
  channel?: "transport" | "client" | "localhost" | null
  platform?: string
  name?: string
  version?: string
  /** The TrUAPI release inside the host; hosts on truapi 0.27 and later only. */
  truapiVersion?: string
  /** Why the host did not say who it is. */
  infoError?: string
}

const INFO_TIMEOUT_MS = 3000

class InfoTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new InfoTimeout()), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

function describeFailure(error: unknown): string {
  if (error instanceof InfoTimeout) return "timeout"
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error)
  return /unsupported/i.test(text ?? "") ? "unsupported" : `failed: ${String(text).slice(0, 200)}`
}

async function truApiInfo(): Promise<Partial<HostIdentity>> {
  const api = await (await loadHostSdk()).getTruApi()
  if (!api) return { infoError: "no client" }
  const abort = new AbortController()
  try {
    return await withTimeout(
      api.system.info({ signal: abort.signal }).match(
        (info): Partial<HostIdentity> => ({
          platform: info.platform,
          name: info.name,
          version: info.version,
          truapiVersion: info.truapiVersion || undefined,
        }),
        (error): Partial<HostIdentity> => ({
          infoError: (error as { tag?: string })?.tag === "Unsupported" ? "unsupported" : describeFailure(error),
        }),
      ),
      INFO_TIMEOUT_MS,
    )
  } catch (error) {
    // Ask the host to drop the call; ours is done waiting either way.
    abort.abort()
    // A core on truapi < 0.27 sends HostInfo without `truapiVersion`, and the
    // 0.33 decoder runs off the end of it: the call rejects with nothing of
    // the answer. That alone dates the core (the channel narrows it down).
    if (error instanceof RangeError) return { infoError: "core older than truapi 0.27" }
    return { infoError: describeFailure(error) }
  }
}

async function identify(): Promise<HostIdentity> {
  const env = detectHostEnvironment()
  if (!isInHost()) return { wire: "none", env }
  const runtime = await awaitHostRuntime()
  if (runtime === "truapi") {
    return { wire: "truapi", env, channel: truApiChannel(), ...(await truApiInfo().catch((e) => ({ infoError: describeFailure(e) }))) }
  }
  // Not asked on codec 1. The release phones' containers may predate
  // `host_info` (the last request in the 0.12 table), and how one that cannot
  // decode a frame reacts is not known; Desktop and dot.li answer it
  // `Unsupported` anyway. The user agent in the export header names the OS.
  return { wire: "codec1", env, infoError: "not asked on codec 1" }
}

let identityPromise: Promise<HostIdentity> | null = null

/** The host's identity, asked once per launch. Never rejects. */
export function getHostIdentity(): Promise<HostIdentity> {
  identityPromise ??= identify().catch(
    (error): HostIdentity => ({ wire: "none", env: detectHostEnvironment(), infoError: describeFailure(error) }),
  )
  return identityPromise
}

/** For tests: ask again next time. */
export function resetHostIdentity(): void {
  identityPromise = null
}

/** One line: `wire=truapi env=… platform=Android name="…" version=… truapi=… channel=…`. */
export function describeHostIdentity(identity: HostIdentity): string {
  const parts = [`wire=${identity.wire}`, `env=${identity.env}`]
  if (identity.platform) parts.push(`platform=${identity.platform}`)
  if (identity.name) parts.push(`name=${JSON.stringify(identity.name)}`)
  if (identity.version) parts.push(`version=${identity.version}`)
  if (identity.wire === "truapi") {
    parts.push(`truapi=${identity.truapiVersion ?? "unknown"}`)
    parts.push(`channel=${identity.channel ?? "none"}`)
  }
  if (identity.infoError) parts.push(`info=${identity.infoError}`)
  return parts.join(" ")
}

/**
 * Ask the host who it is, then log it and put it in the export header. Call
 * once the transport is up, so the codec-1 handshake does not eat the
 * timeout and only the live client is loaded.
 */
export async function logHostIdentity(): Promise<HostIdentity> {
  setLogHeader("host", "asking…")
  const identity = await getHostIdentity()
  const line = describeHostIdentity(identity)
  setLogHeader("host", line)
  console.info(`[Host] identity ${line}`)
  return identity
}

/**
 * Host environment detection.
 *
 * The check is deliberately local: it must not load either host client, since
 * its answer is what decides which one loads.
 *
 * The signals are the three every Polkadot host publishes, and the same three
 * the SDK tested: an iframe parent, the webview mark, or the injected port.
 *
 * The `HostEnvironment` split (desktop-webview vs web-iframe vs standalone)
 * is ours; the hosts expose only the raw signals.
 */

type HostGlobals = {
  __HOST_WEBVIEW_MARK__?: boolean
  __HOST_API_PORT__?: unknown
  __truapi_localhost?: unknown
  /**
   * Cores from trinity #872 up to #2193 build the TrUAPI client in the page
   * and hand it over here.
   */
  __HOST_API_CLIENT__?: { client?: unknown } | null
  /**
   * Cores from trinity #2193 on publish their frame channel here instead, and
   * no longer publish `__HOST_API_CLIENT__`. Only the TrUAPI container sets it.
   */
  __HOST_API_TRANSPORT__?: unknown
  /** The native container installs this when it loads. */
  __container_callback__?: unknown
}

function webviewMark(win: HostGlobals): boolean {
  return win.__HOST_WEBVIEW_MARK__ === true
}

function hostGlobals(): HostGlobals | null {
  return typeof window === "undefined" ? null : (window as HostGlobals)
}

function isIframe(): boolean {
  try {
    return typeof window !== "undefined" && window !== window.top
  } catch {
    // A cross-origin parent throws on access, which is itself the answer.
    return true
  }
}

export type HostEnvironment = "desktop-webview" | "web-iframe" | "standalone"

export function detectHostEnvironment(): HostEnvironment {
  if (!isInHost()) return "standalone"
  const win = hostGlobals()
  return win && webviewMark(win) ? "desktop-webview" : "web-iframe"
}

export function isInHost(): boolean {
  const win = hostGlobals()
  if (!win) return false
  return isIframe() || webviewMark(win) || win.__HOST_API_PORT__ != null
}

/**
 * True when the TrUAPI (Rust) product runtime has already identified itself.
 * That bootstrap mimics the native container's globals
 * (`__HOST_WEBVIEW_MARK__`, `__HOST_API_PORT__`), so every other detector says
 * "in host" — only these two markers tell the runtimes apart. A synchronous
 * sample: on Android the bootstrap can land after the page's own scripts, so
 * code that picks a host client awaits `onTruApi()` instead.
 */
export function isTruApiRuntime(): boolean {
  const win = hostGlobals()
  return win != null && hasTruApiMarker(win)
}

function hasTruApiMarker(win: HostGlobals): boolean {
  // The lockdown container consumes `__truapi_localhost`, so on newer cores
  // that one reads as `undefined` even though the runtime is very much
  // TrUAPI; the container then publishes `__HOST_API_CLIENT__` (older cores)
  // or `__HOST_API_TRANSPORT__` (trinity #2193 on).
  return (
    win.__HOST_API_TRANSPORT__ != null ||
    win.__HOST_API_CLIENT__ != null ||
    win.__truapi_localhost != null
  )
}

/**
 * Which channel a TrUAPI core published, which dates the core (see
 * lib/host/sdk.ts): `transport` from trinity #2193 on (core 0.32), `client`
 * from #872 to #2193, `localhost` when only the bootstrap marker is left.
 * `null` off TrUAPI. For diagnostics only — nothing picks a client by it.
 */
export function truApiChannel(): "transport" | "client" | "localhost" | "iframe" | null {
  const win = hostGlobals()
  if (!win) return null
  if (win.__HOST_API_TRANSPORT__ != null) return "transport"
  if (win.__HOST_API_CLIENT__ != null) return "client"
  if (win.__truapi_localhost != null) return "localhost"
  if (iframePortAdopted) return "iframe"
  return null
}

/**
 * True when a TrUAPI web host (dot.li) handed this frame its port. Such a host
 * runs the core in the browser, and TrUAPI cannot carry the payment platforms
 * over the browser's host-callback bridge yet (truapi RUNTIME.md): every
 * balance, payment and top-up call there answers `Unsupported`.
 */
export function onTruApiWebHost(): boolean {
  return iframePortAdopted
}

export type HostRuntime = "truapi" | "native"

/**
 * How long a framed product waits for a TrUAPI web host to answer before it
 * settles on codec 1. dot.li answers in one round trip: its listener is up
 * before the frame exists and its port is made in advance.
 */
export const IFRAME_PROBE_MS = 1500

/** Set when a TrUAPI web host handed this frame its port (see below). */
let iframePortAdopted = false

/**
 * Sites allowed to hand this frame a host port: the dot.li web hosts (on both
 * networks, subdomains included) and a local host for development and e2e.
 * Anyone can frame the product; only these may act as its host. Phones and
 * Desktop never get here — they are not iframes and publish their globals.
 */
const TRUSTED_HOST_DOMAINS = ["dot.li", "paseo.li"]
const LOCAL_HOSTNAMES = ["localhost", "127.0.0.1"]

export function isTrustedHostOrigin(origin: string | null | undefined): boolean {
  if (!origin || origin === "null") return false
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (LOCAL_HOSTNAMES.includes(url.hostname)) return url.protocol === "http:" || url.protocol === "https:"
  if (url.protocol !== "https:") return false
  return TRUSTED_HOST_DOMAINS.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`))
}

/**
 * Ask a framing host whether it speaks TrUAPI, loading neither client.
 *
 * A TrUAPI web host (`@parity/truapi-host` `createIframeHost`, which dot.li
 * runs since it dropped codec 1 in dotli-community #86, 2026-09-28) never
 * speaks first. It answers a `{type: "truapi-ready"}` message from its frame
 * with `{type: "truapi-init"}` and a MessagePort. That port goes where the SDK
 * looks for one (`window.__HOST_API_PORT__`, adopted by `@parity/truapi`'s
 * iframe provider), so the SDK connects over it without asking again.
 *
 * A codec-1 frame host (`@novasamatech/host-container`, the e2e codec-1 host)
 * reads only Uint8Array frames, ignores the question, and the probe runs out
 * to "native" — the product then starts the codec-1 handshake as before.
 */
function probeIframeHost(timeoutMs: number): Promise<HostRuntime> {
  return new Promise((resolve) => {
    let parent: Window | null = null
    try {
      parent = window.parent
    } catch {
      parent = null
    }
    if (!parent || parent === window || typeof parent.postMessage !== "function") {
      resolve("native")
      return
    }
    const target = parent
    // The framing site, where the browser reports it (not Firefox). A frame
    // whose parent is not a known host never asks and never takes a port: it
    // settles on codec 1, as under a container that does not answer.
    const ancestor = window.location?.ancestorOrigins?.[0]
    const hostOrigin = ancestor && ancestor !== "null" ? ancestor : null
    if (hostOrigin && !isTrustedHostOrigin(hostOrigin)) {
      console.warn(`[Host] ${hostOrigin} is not a known host — not asking it for a TrUAPI port`)
      resolve("native")
      return
    }

    const finish = (value: HostRuntime) => {
      clearInterval(timer)
      clearTimeout(deadline)
      window.removeEventListener("message", onMessage)
      resolve(value)
    }
    const onMessage = (event: MessageEvent) => {
      if (event.source !== target) return
      // Without ancestorOrigins the answer's own origin is all there is to go
      // by, so it is checked against the known hosts either way.
      if (!isTrustedHostOrigin(event.origin)) return
      if (hostOrigin && event.origin !== hostOrigin) return
      if ((event.data as { type?: unknown } | null)?.type !== "truapi-init") return
      const [port] = event.ports ?? []
      if (!port) return
      ;(window as HostGlobals).__HOST_API_PORT__ = port
      iframePortAdopted = true
      console.log(`[Host] TrUAPI web host answered from ${event.origin || "its frame"}`)
      finish("truapi")
    }
    const ask = () => {
      try {
        target.postMessage({ type: "truapi-ready" }, hostOrigin ?? "*")
      } catch {
        // A host that cannot be messaged cannot answer either.
      }
    }
    window.addEventListener("message", onMessage)
    const timer = setInterval(ask, 50)
    const deadline = setTimeout(() => finish("native"), timeoutMs)
    ask()
  })
}

let runtimePromise: Promise<HostRuntime> | null = null

/**
 * Which runtime this launch is on, once that is actually known.
 *
 * `isTruApiRuntime()` reads a global, and on Android that global can arrive
 * late: the bootstrap is registered only after the TrUAPI execution opens, so
 * on a cold start it can land after the page's own scripts. A launch that
 * asked too early answered "native", connected with the codec-1 client, and
 * died ten seconds later on a handshake the Rust core never answers — which is
 * exactly what the device showed on 2026-09-29.
 *
 * So the connection waits for the answer instead of sampling it. It resolves
 * the moment either runtime identifies itself, and falls back to the native
 * container if neither does — that is the one that works on every host that
 * predates TrUAPI.
 *
 * Decided once and shared: every module that picks a host client asks this,
 * so they all pick the same one.
 */
export function awaitHostRuntime(): Promise<HostRuntime> {
  runtimePromise ??= detectHostRuntime(3000)
  return runtimePromise
}

/** True when this launch is inside a host that speaks TrUAPI. */
export async function onTruApi(): Promise<boolean> {
  return isInHost() && (await awaitHostRuntime()) === "truapi"
}

/** For tests: forget the decided runtime. */
export function resetHostRuntime(): void {
  runtimePromise = null
  iframePortAdopted = false
}

async function detectHostRuntime(timeoutMs: number): Promise<HostRuntime> {
  const win = hostGlobals()
  if (!win) return "native"

  const settled = (): HostRuntime | null => {
    if (hasTruApiMarker(win)) return "truapi"
    if (typeof win.__container_callback__ === "function") return "native"
    return null
  }

  const now = settled()
  if (now) return now
  // In an iframe the parent cannot publish anything into this window, so no
  // marker is coming. Ask instead: a TrUAPI web host answers at once.
  if (isIframe()) return probeIframeHost(IFRAME_PROBE_MS)

  return new Promise((resolve) => {
    const finish = (value: HostRuntime) => {
      clearInterval(timer)
      clearTimeout(deadline)
      window.removeEventListener("truapi-native-ready", onReady)
      resolve(value)
    }
    const onReady = () => finish("truapi")
    window.addEventListener("truapi-native-ready", onReady)
    const timer = setInterval(() => {
      const value = settled()
      if (value) finish(value)
    }, 50)
    const deadline = setTimeout(() => finish("native"), timeoutMs)
  })
}

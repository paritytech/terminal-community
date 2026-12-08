"use client"

/**
 * Keep a host subscription open across interrupts.
 *
 * On the TrUAPI transport a connection reset ends every live stream with a
 * `SubscriptionError` (cause `ConnectionResetError`), and the SDK reopens only
 * its own chat, pocket and NFT streams. A stream the terminal holds for the
 * whole session — the host theme, the account's connection status — would
 * otherwise stay stale until the next reload. So an interrupted stream is
 * opened again after a short wait that grows with each failed try, and resets
 * once the stream delivers again. A stream that keeps failing without ever
 * delivering is given up after `maxAttempts`: a host that does not serve the
 * slot at all answers every reopen the same way.
 *
 * A failure to open the stream in the first place is not retried; the caller
 * keeps its default, as before.
 */

export interface InterruptibleSub {
  unsubscribe(): void
  onInterrupt?: (callback: (reason?: unknown) => void) => unknown
}

export const RESUBSCRIBE_DELAYS_MS = [250, 1_000, 5_000, 30_000] as const

export interface ResubscribeOptions {
  /** Shown in the log when the stream is reopened or given up. */
  label: string
  /** Reopens without a delivery in between before giving up. */
  maxAttempts?: number
  delaysMs?: readonly number[]
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/**
 * Open `open(deliver)` and reopen it whenever it is interrupted. Returns a
 * stop function. `onOpenError` hears a failure of the very first open.
 */
export function followAcrossInterrupts<T>(
  open: (deliver: (value: T) => void) => Promise<InterruptibleSub> | InterruptibleSub,
  onValue: (value: T) => void,
  options: ResubscribeOptions,
  onOpenError?: (error: unknown) => void,
): () => void {
  const delays = options.delaysMs ?? RESUBSCRIBE_DELAYS_MS
  const maxAttempts = options.maxAttempts ?? 8
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>))

  let stopped = false
  let current: InterruptibleSub | null = null
  let timer: unknown = null
  let failures = 0
  let generation = 0

  const connect = (first: boolean) => {
    const mine = ++generation
    const deliver = (value: T) => {
      if (stopped || mine !== generation) return
      failures = 0
      onValue(value)
    }
    Promise.resolve()
      .then(() => open(deliver))
      .then(
        (sub) => {
          if (stopped || mine !== generation) {
            sub.unsubscribe()
            return
          }
          current = sub
          sub.onInterrupt?.((reason) => {
            if (stopped || mine !== generation) return
            current = null
            retry(reason)
          })
        },
        (error: unknown) => {
          if (stopped || mine !== generation) return
          if (first) onOpenError?.(error)
          else retry(error)
        },
      )
  }

  const retry = (reason: unknown) => {
    if (failures >= maxAttempts) {
      console.log(`[${options.label}] stream ended and did not come back; keeping the last value`, reason)
      return
    }
    const delay = delays[Math.min(failures, delays.length - 1)]
    failures += 1
    console.log(`[${options.label}] stream interrupted; reopening in ${delay} ms (${failures}/${maxAttempts})`)
    timer = setTimer(() => {
      timer = null
      if (!stopped) connect(false)
    }, delay)
  }

  connect(true)

  return () => {
    stopped = true
    if (timer != null) clearTimer(timer)
    current?.unsubscribe()
    current = null
  }
}

/**
 * pay/cheque deeplink builder + amount helpers.
 *
 *   polkadotapp://pay/cheque?id=<id>&amount=<amount>&key=<key>[&name=<name>]
 *
 * NOTE: the original spec (Appendix F) used `polkadotapp://w3spay.dot/pay-w3s`,
 * but the Polkadot App moved the native handler to the `pay` host / `/cheque`
 * path (Android PR #757 `W3sPayDeepLinkHandler`). A `*.dot` host is intercepted
 * by the wildcard product-SPA handler and opened in the in-app browser, so it
 * never reaches the native cheque flow — the `pay/cheque` form is required.
 *
 * - `id`:     non-empty, alphanumeric only (Android `id.all(isLetterOrDigit)`).
 * - `amount`: decimal string, ≤ 2 places, value ≤ 10000.
 * - `key`:    Base64URL of the RAW 32-byte ephemeral X25519 public key (RFC 7748
 *             u-coordinate, no point prefix). Android runs it through
 *             `requireX25519PublicKey()` — exactly 32 bytes or the scan is
 *             rejected, so the old 33-byte compressed secp256r1 form no longer
 *             routes (Polkadot App PR #973).
 * - `name`:   optional URL-encoded recipient label shown to the payer.
 */

import { X25519_KEY_BYTES } from "./keys";

export const PAY_W3S_DEEPLINK_BASE = "polkadotapp://pay/cheque";

/** Max payable amount per the spec. */
export const MAX_AMOUNT = 10000;

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const AMOUNT_INPUT = /^(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Normalize an amount with at most two decimals ("12", "12.5", "12.50") to
 * exactly two ("12.00", "12.50"). This matches the `W3sPaymentDataV1.amount`
 * shape the Android sender emits (`/^\d+\.\d{2}$/`), so the deeplink amount and
 * the decrypted-payload amount compare byte-for-byte.
 *
 * Never rounds: "12.345", "1e3", " 7" and "-1" throw, so the cheque asks for
 * exactly the amount the sale records. Round to cents before calling this.
 */
export function normalizeAmount(amount: string): string {
  const match = AMOUNT_INPUT.exec(amount);
  if (!match) {
    throw new Error(`invalid amount: ${JSON.stringify(amount)}`);
  }
  const units = BigInt(match[1]);
  const cents = (match[2] ?? "").padEnd(2, "0");
  if (units * 100n + BigInt(cents) > BigInt(MAX_AMOUNT) * 100n) {
    throw new Error(`amount exceeds max ${MAX_AMOUNT}: ${amount}`);
  }
  return `${units}.${cents}`;
}

export interface PayW3sDeeplinkParams {
  id: string;
  /** Decimal amount; will be normalized to 2dp. */
  amount: string;
  /** Raw 32-byte X25519 public key (the terminal's per-sale ephemeral key). */
  publicKey: Uint8Array;
  /** Optional recipient label shown to the payer (e.g. the shop name). */
  name?: string;
}

export function buildPayW3sDeeplink(params: PayW3sDeeplinkParams): string {
  if (!params.id || !/^[a-zA-Z0-9]+$/.test(params.id)) {
    // Android requires `id.all(Char::isLetterOrDigit)`; reject early so a bad
    // id surfaces here instead of silently failing to route on the phone.
    throw new Error(`payment id must be non-empty alphanumeric: ${JSON.stringify(params.id)}`);
  }
  if (params.publicKey.length !== X25519_KEY_BYTES) {
    // Same gate the phone applies (`requireX25519PublicKey`); failing here
    // beats printing a QR the customer app will silently refuse to scan.
    throw new Error(
      `key must be a raw ${X25519_KEY_BYTES}-byte X25519 public key (got ${params.publicKey.length})`,
    );
  }
  const search = new URLSearchParams({
    id: params.id,
    amount: normalizeAmount(params.amount),
    key: base64url(params.publicKey),
  });
  if (params.name && params.name.trim()) {
    search.set("name", params.name.trim());
  }
  return `${PAY_W3S_DEEPLINK_BASE}?${search.toString()}`;
}

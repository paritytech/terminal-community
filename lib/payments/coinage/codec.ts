/**
 * SCALE codecs for the W3S Coinage "cheque" wire format.
 *
 * Mirrors the Android sender (`W3sPaymentScale.kt`). The encoding is the wire
 * contract shared with the customer app; if it changes, update both ends.
 *
 * Binding rules: `ByteArray` → `Vec<u8>` (compact len + bytes); `@FixedLength(N)`
 * → exactly N raw bytes (`X25519PublicKeyScale` is `@FixedLength(32)`);
 * `String` → `Vec<u8>` UTF-8; `ULong` → `u64` LE; `List<T>` → `Vec<T>`.
 * Field order is the contract — do not reorder.
 */
import { Bytes, Struct, Vector, str, u64 } from "scale-ts";

/** Statement-store envelope. Wire field order: encryptedData, ephemeralPublicKey. */
export interface W3sEncryptedPayloadV1 {
  /** ChaCha20-Poly1305(nonce(12) ‖ ciphertext ‖ tag(16)) over SCALE(W3sPaymentDataV1). */
  encryptedData: Uint8Array;
  /** Sender's ephemeral X25519 public key: raw 32-byte RFC 7748 u-coordinate, no prefix. */
  ephemeralPublicKey: Uint8Array;
}

/** Decrypted payment payload. Wire field order: amount, timestamp, coins, id. */
export interface W3sPaymentDataV1 {
  /** Decimal string with "." separator and exactly two decimal places (HALF_UP). */
  amount: string;
  /** Sender wall-clock at submission time, in unix milliseconds. */
  timestamp: bigint;
  /**
   * Coin secret keys claimed by this payment. Each is exactly 64 bytes: the
   * sr25519 secret = 32-byte scalar ‖ 32-byte nonce, as the Android sender
   * emits (`TransferMemoBuilder`: `keyPair.privateKey + keyPair.nonce`) and as
   * the host consumes it (`createKeypairFromSecret`, host-api `Sr25519SecretKey
   * = Bytes(64)`).
   */
  coins: Uint8Array[];
  /** Payment id (the deeplink `id`). */
  id: string;
}

/**
 * Raw X25519 public key length. Any 32-byte string is a valid key (no on-curve
 * check exists for Montgomery u-coordinates), so length is the whole shape —
 * the old 33/65-byte secp256r1 point encodings fail here by construction.
 */
export const EPHEMERAL_KEY_BYTES = 32;

export const W3sEncryptedPayloadV1Codec = Struct({
  encryptedData: Bytes(),
  ephemeralPublicKey: Bytes(EPHEMERAL_KEY_BYTES),
});

export const W3sPaymentDataV1Codec = Struct({
  amount: str,
  timestamp: u64,
  coins: Vector(Bytes()),
  id: str,
});

export const encodeW3sEncryptedPayloadV1 = (
  payload: W3sEncryptedPayloadV1,
): Uint8Array => {
  assertEphemeralKeyShape(payload.ephemeralPublicKey);
  return W3sEncryptedPayloadV1Codec.enc(payload);
};

export const decodeW3sEncryptedPayloadV1 = (
  bytes: Uint8Array,
): W3sEncryptedPayloadV1 => {
  if (bytes.length > MAX_STATEMENT_DATA_BYTES) {
    throw new CodecError(`envelope is ${bytes.length} bytes (at most ${MAX_STATEMENT_DATA_BYTES})`);
  }
  const decoded = W3sEncryptedPayloadV1Codec.dec(bytes);
  assertEphemeralKeyShape(decoded.ephemeralPublicKey);
  return decoded;
};

export const encodeW3sPaymentDataV1 = (
  payload: W3sPaymentDataV1,
): Uint8Array => {
  assertAmountShape(payload.amount);
  for (const coin of payload.coins) {
    if (coin.length !== COIN_SECRET_BYTES) {
      throw new CodecError(`coins[i] must be exactly ${COIN_SECRET_BYTES} bytes (got ${coin.length})`);
    }
  }
  return W3sPaymentDataV1Codec.enc(payload);
};

export const decodeW3sPaymentDataV1 = (bytes: Uint8Array): W3sPaymentDataV1 => {
  // Bounded before the decoder runs: it builds every element of `coins` before
  // the per-coin length check below, so a stranger's cheque of empty "coins"
  // would cost one object per byte on the main thread.
  if (bytes.length > MAX_PAYMENT_DATA_BYTES) {
    throw new CodecError(`payment data is ${bytes.length} bytes (at most ${MAX_PAYMENT_DATA_BYTES})`);
  }
  const coinCount = declaredCoinCount(bytes);
  if (coinCount > MAX_COINS_PER_CHEQUE) {
    throw new CodecError(`cheque declares ${coinCount} coins (at most ${MAX_COINS_PER_CHEQUE})`);
  }
  const decoded = W3sPaymentDataV1Codec.dec(bytes);
  assertAmountShape(decoded.amount);
  for (const [i, coin] of decoded.coins.entries()) {
    if (coin.length !== COIN_SECRET_BYTES) {
      throw new CodecError(`coins[${i}] must be exactly ${COIN_SECRET_BYTES} bytes (got ${coin.length})`);
    }
  }
  return decoded;
};

/**
 * Each coin secret key is a 64-byte sr25519 secret (scalar ‖ nonce). See
 * `coins` in W3sPaymentDataV1 for the cross-references to the Android sender/host.
 */
export const COIN_SECRET_BYTES = 64;

/**
 * Most coins one cheque may carry: far more than a real cheque holds, even
 * from a wallet of many small coins. The cap only bounds how much a stranger
 * posting on the payment topic can make the terminal decode.
 */
export const MAX_COINS_PER_CHEQUE = 1024;

/**
 * Largest payment data (the decrypted cheque) accepted: every coin with its
 * 2-byte length prefix, plus room for the amount, timestamp and id.
 */
export const MAX_PAYMENT_DATA_BYTES = MAX_COINS_PER_CHEQUE * (COIN_SECRET_BYTES + 2) + 1024;

/**
 * Largest statement data accepted: the payment data plus the envelope around
 * it (ephemeral key, nonce, AEAD tag, length prefixes).
 */
export const MAX_STATEMENT_DATA_BYTES = MAX_PAYMENT_DATA_BYTES + 256;

/**
 * Read a SCALE compact integer at `offset`: its value (`Infinity` past
 * 2^30 − 1, more than any count here can be) and how many bytes it takes.
 */
function readCompact(bytes: Uint8Array, offset: number): { value: number; size: number } {
  const first = bytes[offset];
  if (first === undefined) throw new CodecError("payment data ends inside a length prefix");
  switch (first & 0b11) {
    case 0:
      return { value: first >> 2, size: 1 };
    case 1: {
      if (offset + 2 > bytes.length) throw new CodecError("payment data ends inside a length prefix");
      return { value: (first | (bytes[offset + 1] << 8)) >>> 2, size: 2 };
    }
    case 2: {
      if (offset + 4 > bytes.length) throw new CodecError("payment data ends inside a length prefix");
      const v = (first | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 2;
      return { value: v, size: 4 };
    }
    default:
      return { value: Infinity, size: (first >> 2) + 5 };
  }
}

/** The number of coins the payment data says it carries, read without decoding them. */
function declaredCoinCount(bytes: Uint8Array): number {
  // amount: str (compact length + UTF-8), then timestamp: u64, then coins.
  const amount = readCompact(bytes, 0);
  if (amount.value === Infinity) throw new CodecError("amount is too long");
  return readCompact(bytes, amount.size + amount.value + 8).value;
}

/** Thrown when bytes do not match the wire contract. */
export class CodecError extends Error {
  override readonly name = "CodecError";
}

function assertEphemeralKeyShape(bytes: Uint8Array): void {
  if (bytes.length !== EPHEMERAL_KEY_BYTES) {
    throw new CodecError(
      `ephemeralPublicKey must be a raw ${EPHEMERAL_KEY_BYTES}-byte X25519 key (got ${bytes.length})`,
    );
  }
}

const AMOUNT_RE = /^\d+\.\d{2}$/;
function assertAmountShape(amount: string): void {
  if (!AMOUNT_RE.test(amount)) {
    throw new CodecError(
      `amount must match /^\\d+\\.\\d{2}$/ (got ${JSON.stringify(amount)})`,
    );
  }
}

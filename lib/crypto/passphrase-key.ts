/**
 * Where the report passphrase is kept in this frame's localStorage. Its own
 * module so the log capture (loaded before anything else, see
 * instrumentation-client.ts) can register the phrase for redaction without
 * pulling in the crypto behind lib/crypto/manual-key.ts.
 */
export const MANUAL_PASSPHRASE_STORAGE_KEY = "t3rminal:manual-encryption-passphrase";

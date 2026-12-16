import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGO = "aes-256-gcm";
const IV_LEN = 12;

function keyBytes(): Buffer | null {
  const raw = process.env.NID_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  // Accept 64-char hex or 32-byte base64.
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  try {
    const buf = Buffer.from(raw, "base64");
    if (buf.length === 32) return buf;
  } catch {
    /* fall through */
  }
  return null;
}

/** Encrypt a normalized NID. Returns null when encryption is not configured. */
export function encryptNid(nidDigits: string): string | null {
  const key = keyBytes();
  if (!key) return null;
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, key, iv);
  const enc = Buffer.concat([cipher.update(nidDigits, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString("base64");
}

/** Decrypt ciphertext produced by encryptNid. Returns null on failure. */
export function decryptNid(ciphertext: string | null | undefined): string | null {
  if (!ciphertext) return null;
  const key = keyBytes();
  if (!key) return null;
  try {
    const buf = Buffer.from(ciphertext, "base64");
    if (buf.length < IV_LEN + 16) return null;
    const iv = buf.subarray(0, IV_LEN);
    const tag = buf.subarray(IV_LEN, IV_LEN + 16);
    const data = buf.subarray(IV_LEN + 16);
    const decipher = createDecipheriv(ALGO, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString(
      "utf8",
    );
  } catch {
    return null;
  }
}

export function isNidEncryptionConfigured(): boolean {
  return keyBytes() != null;
}

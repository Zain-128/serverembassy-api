import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Small symmetric encryption for secrets kept in the database (mailbox
 * passwords). AES-256-GCM with a key derived from MAIL_SECRET_KEY, or from
 * JWT_SECRET when that is not set. Output: "v1:<iv>:<tag>:<ciphertext>" (base64).
 * Changing the key makes stored secrets unreadable: they must be entered again.
 */
function key() {
  const base = process.env.MAIL_SECRET_KEY || process.env.JWT_SECRET || "";
  if (base.length < 16) throw new Error("MAIL_SECRET_KEY / JWT_SECRET is not set");
  return createHash("sha256").update(`mail-secret:${base}`).digest();
}

export function sealSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}

export function openSecret(sealed: string): string {
  const [v, iv, tag, data] = sealed.split(":");
  if (v !== "v1" || !iv || !tag || !data) throw new Error("Unreadable secret");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

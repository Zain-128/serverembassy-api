import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { env } from "../config/env.js";
import { AppError } from "../lib/errors.js";

/**
 * Admin image uploads (blog covers and in-article images). Files live outside
 * the app folder, because each deploy replaces /var/www/api.
 */
export const UPLOAD_DIR = path.resolve(
  env.UPLOAD_DIR || (env.NODE_ENV === "production" ? "/srv/data/api-uploads" : "uploads"),
);

export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/** Detect the image type from its first bytes; the Content-Type header is not trusted. */
export function imageExtension(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (buf.toString("ascii", 0, 6) === "GIF87a" || buf.toString("ascii", 0, 6) === "GIF89a") return "gif";
  if (buf.toString("ascii", 4, 12) === "ftypavif") return "avif";
  return null;
}

/** Saves the image and returns its path under /uploads, e.g. /uploads/2026/12/ab12cd34.webp. */
export async function saveImage(body: unknown): Promise<string> {
  if (!Buffer.isBuffer(body) || body.length === 0) {
    throw new AppError(400, "Send the image file as the request body");
  }
  const ext = imageExtension(body);
  if (!ext) throw new AppError(415, "Only JPG, PNG, WebP, GIF or AVIF images can be uploaded");

  const now = new Date();
  const dir = path.join(String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, "0"));
  const name = `${crypto.randomBytes(10).toString("hex")}.${ext}`;
  await mkdir(path.join(UPLOAD_DIR, dir), { recursive: true });
  await writeFile(path.join(UPLOAD_DIR, dir, name), body);
  return `/uploads/${dir}/${name}`;
}

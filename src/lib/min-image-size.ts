import sharp from "sharp";

/**
 * Google Merchant Center refuses product images under 500 x 500 pixels (from 31 January 2027).
 * A smaller product picture is enlarged to fit 500 x 500 when both sides are short, then
 * placed in the middle of a white square at least 500 pixels wide. Larger pictures, animated
 * ones and anything sharp cannot read are returned unchanged.
 */
export const MIN_IMAGE_SIDE = 500;

export async function atLeastMinSize(body: Buffer, ext: string): Promise<{ body: Buffer; ext: string }> {
  try {
    const meta = await sharp(body).metadata();
    // Photos stored sideways (EXIF 5-8) are turned upright below, which swaps the sides.
    const turned = (meta.orientation ?? 1) >= 5;
    const w = (turned ? meta.height : meta.width) ?? 0;
    const h = (turned ? meta.width : meta.height) ?? 0;
    if (!w || !h || (meta.pages ?? 1) > 1 || Math.min(w, h) >= MIN_IMAGE_SIDE) return { body, ext };

    const grow = Math.max(w, h) < MIN_IMAGE_SIDE ? MIN_IMAGE_SIDE / Math.max(w, h) : 1;
    const fw = Math.round(w * grow);
    const fh = Math.round(h * grow);
    const side = Math.max(fw, fh, MIN_IMAGE_SIDE);
    const left = Math.floor((side - fw) / 2);
    const top = Math.floor((side - fh) / 2);
    const out = await sharp(body)
      .rotate()
      .resize(fw, fh, { kernel: "lanczos3" })
      .flatten({ background: "#ffffff" })
      .extend({ left, right: side - fw - left, top, bottom: side - fh - top, background: "#ffffff" })
      .jpeg({ quality: 90 })
      .toBuffer();
    return { body: out, ext: "jpg" };
  } catch {
    return { body, ext };
  }
}

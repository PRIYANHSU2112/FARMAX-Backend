import { UnsupportedMediaTypeError } from '@farmx/common/errors';
import sharp from 'sharp';

import type { ProcessedMedia } from '../media.types.js';

export const IMAGE_MAX_WIDTH = 1920;
export const IMAGE_MAX_HEIGHT = 1080;
export const WEBP_QUALITY = 80;
export const THUMB_SIZE = 200;
export const THUMB_QUALITY = 70;
/** Decompression-bomb guard: refuse images above 40 megapixels before decoding them fully. */
const MAX_INPUT_PIXELS = 40_000_000;

/**
 * An image that has a thumbnail is stored as `<uuid>-t.webp`, the thumbnail beside it as
 * `<uuid>-t200.webp`: clients build the address from the image URL, and images from before
 * thumbnails (`<uuid>.webp`) are never asked for one.
 */
export const imageKeys = (folder: string, id: string) => ({
  key: `${folder}/${id}-t.webp`,
  thumbKey: `${folder}/${id}-t${String(THUMB_SIZE)}.webp`,
});

/** Small copy for tables and pickers, made from the compressed image (already upright, no metadata). */
export const makeThumbnail = (image: Buffer): Promise<Buffer> =>
  sharp(image)
    .resize({ width: THUMB_SIZE, height: THUMB_SIZE, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: THUMB_QUALITY })
    .toBuffer();

/**
 * Auto-orient (EXIF), fit inside 1920×1080 (or `box`) without enlarging, encode WebP q80.
 * sharp drops all metadata by default, so EXIF/GPS never reaches the bucket.
 */
export async function compressImage(
  input: string | Buffer,
  box: { width: number; height: number } = { width: IMAGE_MAX_WIDTH, height: IMAGE_MAX_HEIGHT },
): Promise<ProcessedMedia> {
  try {
    const { data, info } = await sharp(input, {
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: 'error',
    })
      .rotate()
      .resize({
        width: box.width,
        height: box.height,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer({ resolveWithObject: true });
    return {
      body: data,
      contentType: 'image/webp',
      extension: 'webp',
      width: info.width,
      height: info.height,
    };
  } catch (error) {
    throw new UnsupportedMediaTypeError(
      'Image is corrupt, unsupported or larger than 40 megapixels',
      { cause: error },
    );
  }
}

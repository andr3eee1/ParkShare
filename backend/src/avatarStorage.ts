import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';

/**
 * Avatar processing and storage.
 *
 * Every upload is decoded and re-encoded by sharp into a fresh 512x512 WebP named
 * `<uuid>.webp`. The client's file name, extension and metadata (EXIF, GPS) are
 * never kept, so an uploaded HTML/SVG/script can never be served back.
 *
 * Stored on local disk under `uploads/avatars/` and served by the backend at
 * `/uploads/avatars/<uuid>.webp` (on the VPS the folder is in the daily backup).
 */

export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
export const ALLOWED_AVATAR_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const ALLOWED_DECODED_FORMATS = new Set(['jpeg', 'png', 'webp']);
const AVATAR_SIZE = 512;
// Reject decompression bombs: 5 MB of PNG can claim gigapixel dimensions.
const MAX_INPUT_PIXELS = 40_000_000;

const LOCAL_DIR = path.join('uploads', 'avatars');
const LOCAL_URL_PREFIX = '/uploads/avatars/';
const AVATAR_KEY_RE = /^avatars\/[0-9a-f-]{36}\.webp$/;

export class InvalidImageError extends Error {}

/**
 * Checks the real file type from its magic bytes (via sharp's decoder) and
 * re-encodes it to a square WebP with all metadata stripped.
 */
export async function processAvatar(input: Buffer): Promise<Buffer> {
  let format: string | undefined;
  try {
    format = (await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata()).format;
  } catch {
    throw new InvalidImageError('File is not a valid image.');
  }
  if (!format || !ALLOWED_DECODED_FORMATS.has(format)) {
    throw new InvalidImageError('Only JPEG, PNG and WebP images are allowed.');
  }

  try {
    return await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, animated: false })
      .rotate() // apply EXIF orientation before the metadata is dropped
      .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover' })
      .webp({ quality: 82 })
      .toBuffer(); // sharp drops EXIF/GPS/ICC unless withMetadata() is called
  } catch {
    throw new InvalidImageError('File is not a valid image.');
  }
}

/** Stores an already processed WebP avatar and returns its public URL. */
export async function storeAvatar(webp: Buffer): Promise<string> {
  const key = `avatars/${randomUUID()}.webp`;
  await fs.mkdir(LOCAL_DIR, { recursive: true });
  await fs.writeFile(path.join('uploads', key), webp, { flag: 'wx' });
  return `/uploads/${key}`;
}

/**
 * Deletes an avatar we stored earlier. URLs we did not create (external links,
 * other users' legacy files) are ignored. Never throws: a failed cleanup must not
 * fail the user's request.
 */
export async function deleteAvatar(avatarUrl: string | null | undefined, ownerId: string): Promise<void> {
  if (!avatarUrl) return;
  try {
    if (avatarUrl.startsWith(LOCAL_URL_PREFIX)) {
      const key = avatarUrl.slice('/uploads/'.length);
      if (!AVATAR_KEY_RE.test(key)) return;
      await fs.rm(path.join('uploads', key), { force: true });
      return;
    }

    // Legacy uploads were saved as /uploads/<userId>-<timestamp>.<ext>; only remove the owner's own files.
    const legacy = /^\/uploads\/([^/]+)$/.exec(avatarUrl);
    if (legacy && legacy[1].startsWith(`${ownerId}-`) && path.basename(legacy[1]) === legacy[1]) {
      await fs.rm(path.join('uploads', legacy[1]), { force: true });
    }
  } catch (error) {
    console.error('[Avatar delete] cleanup failed:', error);
  }
}

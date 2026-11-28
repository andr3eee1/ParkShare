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
 * Storage backend:
 *  - Supabase Storage when SUPABASE_URL + SUPABASE_SECRET_KEY are set
 *    (public bucket, served from *.supabase.co, i.e. not our API origin, and survives redeploys).
 *  - Otherwise local disk under `uploads/avatars/` (development fallback).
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

const supabaseConfig = () => {
  // Accept the base project URL, also if pasted with the REST suffix (".../rest/v1").
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  // New-style secret key (sb_secret_...). The legacy service_role JWT still works as a fallback.
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = process.env.SUPABASE_AVATAR_BUCKET || 'avatars';
  return url && key ? { url, key, bucket } : null;
};

/**
 * Auth headers for the Storage API. New secret keys (sb_secret_...) are not JWTs and
 * go in the `apikey` header only; the legacy service_role JWT also needs `Authorization`.
 */
const supabaseAuthHeaders = (key: string): Record<string, string> =>
  key.startsWith('sb_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };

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
  const supabase = supabaseConfig();

  if (supabase) {
    const res = await fetch(`${supabase.url}/storage/v1/object/${supabase.bucket}/${key}`, {
      method: 'POST',
      headers: {
        ...supabaseAuthHeaders(supabase.key),
        'Content-Type': 'image/webp',
        'Cache-Control': 'max-age=31536000',
        'x-upsert': 'false',
      },
      body: new Uint8Array(webp),
    });
    if (!res.ok) {
      throw new Error(`Supabase Storage upload failed: ${res.status} ${await res.text().catch(() => '')}`);
    }
    return `${supabase.url}/storage/v1/object/public/${supabase.bucket}/${key}`;
  }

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
    const supabase = supabaseConfig();
    if (supabase) {
      const publicPrefix = `${supabase.url}/storage/v1/object/public/${supabase.bucket}/`;
      if (avatarUrl.startsWith(publicPrefix)) {
        const key = avatarUrl.slice(publicPrefix.length);
        if (!AVATAR_KEY_RE.test(key)) return;
        const res = await fetch(`${supabase.url}/storage/v1/object/${supabase.bucket}/${key}`, {
          method: 'DELETE',
          headers: supabaseAuthHeaders(supabase.key),
        });
        if (!res.ok && res.status !== 404) console.error('[Avatar delete] Supabase returned', res.status);
        return;
      }
    }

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

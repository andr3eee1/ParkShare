import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import { processAvatar, storeAvatar, deleteAvatar, InvalidImageError } from './avatarStorage';

/** Checks avatar validation, re-encoding and local storage. No database, no network. */
async function run() {
  // Force the local-disk backend for this test.
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(msg);
    console.log(`  ✓ ${msg}`);
  };
  const rejects = async (input: Buffer) => {
    try {
      await processAvatar(input);
      return false;
    } catch (e) {
      return e instanceof InvalidImageError;
    }
  };
  const solid = (w: number, h: number) =>
    sharp({ create: { width: w, height: h, channels: 3, background: { r: 30, g: 120, b: 200 } } });

  console.log('🧪 Avatar upload selftest');

  for (const fmt of ['jpeg', 'png', 'webp'] as const) {
    const out = await processAvatar(await solid(800, 600)[fmt]().toBuffer());
    const meta = await sharp(out).metadata();
    assert(meta.format === 'webp' && meta.width === 512 && meta.height === 512, `${fmt} is re-encoded to 512x512 WebP`);
  }

  const withExif = await solid(400, 400)
    .jpeg()
    .withExif({ IFD0: { Make: 'TestCam', Copyright: 'secret-location' } })
    .toBuffer();
  assert(!!(await sharp(withExif).metadata()).exif, 'test input really carries EXIF');
  assert(!(await sharp(await processAvatar(withExif)).metadata()).exif, 'EXIF metadata is stripped');

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
  assert(await rejects(svg), 'SVG with script is rejected');
  assert(await rejects(Buffer.from('<html><script>alert(document.cookie)</script></html>')), 'HTML is rejected');
  assert(await rejects(await solid(10, 10).gif().toBuffer()), 'GIF is rejected (not in the allowed list)');
  assert(await rejects(Buffer.from('not an image at all')), 'random bytes are rejected');

  const bomb = await sharp({ create: { width: 10000, height: 5000, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer();
  assert(await rejects(bomb), 'decompression bomb (50 MP) is rejected');

  const url = await storeAvatar(await processAvatar(await solid(100, 100).png().toBuffer()));
  const file = path.join('uploads', url.slice('/uploads/'.length));
  assert(/^\/uploads\/avatars\/[0-9a-f-]{36}\.webp$/.test(url), 'stored as /uploads/avatars/<uuid>.webp');
  assert(fs.existsSync(file), 'file exists on disk');
  await deleteAvatar(url, 'any-user');
  assert(!fs.existsSync(file), 'deleteAvatar removes it');

  const legacy = path.join('uploads', 'someone-else-123.png');
  fs.writeFileSync(legacy, 'x');
  await deleteAvatar('/uploads/someone-else-123.png', 'attacker');
  assert(fs.existsSync(legacy), "legacy file of another user is not deleted");
  await deleteAvatar('/uploads/someone-else-123.png', 'someone-else');
  assert(!fs.existsSync(legacy), 'legacy file of the owner is deleted');
  await deleteAvatar('/uploads/../package.json', 'x');
  assert(fs.existsSync('package.json'), 'path traversal URLs are ignored');

  console.log('✅ Avatar upload selftest passed');
}

run().catch((err) => {
  console.error('❌ Avatar upload selftest failed:', err.message);
  process.exit(1);
});

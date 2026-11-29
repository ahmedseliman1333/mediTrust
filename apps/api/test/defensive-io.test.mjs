import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { readBoundedBytes } from '../../../dist/bounded-body.js';
import { PrivateImages, safeImage, sha256 } from '../../../dist/storage.js';

test('image normalization accepts JPEG and PNG with matching declarations', async () => {
  const image = sharp({ create: { width: 6, height: 6, channels: 3, background: 'white' } });
  const png = await image.clone().png().toBuffer();
  const jpeg = await image.clone().jpeg().toBuffer();

  for (const [bytes, type] of [[png, 'image/png'], [jpeg, 'image/jpeg']]) {
    assert.equal((await sharp(await safeImage(bytes, type)).metadata()).format, 'jpeg');
  }
  await assert.rejects(safeImage(png, 'image/jpeg'), { message: 'Image could not be verified' });
  await assert.rejects(safeImage(png, ['image/png']), { message: 'Image type is unsupported' });
});

test('bounded reads accept the exact limit and cancel oversized streams', async () => {
  const bytes = Buffer.from('1234');
  const complete = new Response(bytes).body;
  assert.deepEqual(await readBoundedBytes(complete, 4, 'size limit'), bytes);
  let canceled = false;
  const oversized = new ReadableStream({
    pull(controller) { controller.enqueue(bytes); },
    cancel() { canceled = true; },
  });
  await assert.rejects(readBoundedBytes(oversized, 7, 'size limit'), { message: 'size limit' });
  assert.ok(canceled);
  assert.equal(oversized.locked, false);
});

test('local image reads verify integrity within a fixed size limit', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'medical-private-images-'));
  const previousRoot = process.env.PRIVATE_UPLOAD_DIR;
  const previousBucket = process.env.PRIVATE_S3_BUCKET;
  const previousEnv = process.env.NODE_ENV;
  process.env.PRIVATE_UPLOAD_DIR = root;
  process.env.NODE_ENV = 'test';
  delete process.env.PRIVATE_S3_BUCKET;
  context.after(async () => {
    if (previousRoot === undefined) delete process.env.PRIVATE_UPLOAD_DIR;
    else process.env.PRIVATE_UPLOAD_DIR = previousRoot;
    if (previousBucket !== undefined) process.env.PRIVATE_S3_BUCKET = previousBucket;
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
    await rm(root, { recursive: true, force: true });
  });
  const store = new PrivateImages();
  const bytes = Buffer.from('stored bytes');
  const digest = sha256(bytes);
  const key = `8143f211-82dc-4ca5-9c68-daafde379e69/PRESCRIPTION/${digest}.jpg`;
  await store.save(key, bytes);
  assert.deepEqual(await store.read(key, digest), bytes);
  await assert.rejects(store.read(key, '0'.repeat(64)), { message: 'Image integrity check failed' });
  await writeFile(join(root, key), Buffer.alloc(12 * 1024 * 1024 + 1));
  await assert.rejects(store.read(key, digest), { message: 'Stored image exceeds size limit' });
});

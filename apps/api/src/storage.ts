import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { addAbortSignal, Readable } from 'node:stream';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';
import { readBoundedBytes } from './bounded-body.js';
import { required } from './db.js';

export const maxImageBytes = 6 * 1024 * 1024;
const maxInputPixels = 12_000_000;
const maxStoredImageBytes = 12 * 1024 * 1024;
const imageSignatures = {
  jpeg: Buffer.from([0xff, 0xd8, 0xff]),
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
};
const keyPattern = /^[a-f0-9-]{36}\/(?:PRESCRIPTION|LAB_REPORT)\/[a-f0-9]{64}\.jpg$/;

export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export async function safeImage(bytes: unknown, contentType: unknown) {
  if (!Buffer.isBuffer(bytes) || !bytes.byteLength || bytes.byteLength > maxImageBytes) {
    throw new BadRequestException('Select a JPG or PNG image up to 6 MB');
  }
  if (typeof contentType !== 'string') throw new BadRequestException('Image type is unsupported');
  const format = contentType === 'image/png' ? 'png' : contentType === 'image/jpeg' ? 'jpeg' : undefined;
  if (!format) throw new BadRequestException('Image type is unsupported');
  const signature = imageSignatures[format];
  if (!bytes.subarray(0, signature.length).equals(signature)) {
    throw new BadRequestException('Image could not be verified');
  }
  try {
    const image = sharp(bytes, { limitInputPixels: maxInputPixels, failOn: 'warning' });
    const meta = await image.metadata();
    if (meta.format !== format || (meta.pages ?? 1) > 1) throw new Error('Invalid image');
    const normalized = await image.rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#fff' }).jpeg({ quality: 88 }).toBuffer();
    if (normalized.byteLength > maxStoredImageBytes) throw new Error('Normalized image exceeds size limit');
    return normalized;
  } catch {
    throw new BadRequestException('Image could not be verified');
  }
}

export class PrivateImages {
  private readonly bucket = process.env.PRIVATE_S3_BUCKET;
  private readonly client = this.bucket ? new S3Client({ region: required('AWS_REGION') }) : undefined;
  private readonly root = resolve(process.env.PRIVATE_UPLOAD_DIR ?? '.private-uploads');

  constructor() {
    if (process.env.NODE_ENV === 'production' && !this.bucket) throw new Error('Private S3 storage is required');
  }

  async save(key: string, bytes: Buffer) {
    if (!keyPattern.test(key)) throw new Error('Invalid storage key');
    if (this.client) {
      try {
        await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes,
          ContentType: 'image/jpeg', IfNoneMatch: '*', ServerSideEncryption: 'aws:kms', SSEKMSKeyId: required('PRIVATE_S3_KMS_KEY') }),
        { abortSignal: AbortSignal.timeout(30_000) });
      } catch (error) {
        if (!(error && typeof error === 'object' && 'name' in error && error.name === 'PreconditionFailed')) throw error;
      }
      return;
    }
    const file = resolve(this.root, key);
    const temporary = `${file}.${randomUUID()}.tmp`;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      try { await link(temporary, file); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  async read(key: string, digest: string) {
    if (!keyPattern.test(key)) throw new Error('Invalid storage key');
    const signal = AbortSignal.timeout(15_000);
    let stream: Readable;
    if (this.client) {
      const { Body } = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: signal });
      if (!(Body instanceof Readable)) throw new Error('Stored image is unavailable');
      stream = addAbortSignal(signal, Body);
    } else {
      stream = createReadStream(resolve(this.root, key), { end: maxStoredImageBytes, signal });
    }
    const byteStream = Readable.toWeb(stream, { strategy: { size: (chunk: Uint8Array) => chunk.byteLength } });
    const data = await readBoundedBytes(byteStream, maxStoredImageBytes, 'Stored image exceeds size limit');
    if (sha256(data) !== digest) throw new Error('Image integrity check failed');
    return data;
  }
}

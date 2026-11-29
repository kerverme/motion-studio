import { createHash } from 'node:crypto';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { privateStorage } from './reverse-storage.js';
import type { ByteRange } from './byte-range.js';

export type FinishedFile = { bytes: number; sha256: string };
export type RevideoStore = {
  prepare(
    key: string,
    file: FinishedFile
  ): Promise<{ upload_url?: string; headers?: Record<string, string> }>;
  verify(key: string, file: FinishedFile): Promise<void>;
  read(key: string, range: ByteRange | null): Promise<ReadableStream<Uint8Array>>;
};

export class RevideoIntegrityError extends Error {}

export function revideoStore({ client, bucket } = privateStorage()): RevideoStore {
  async function head(key: string) {
    try {
      return await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    } catch (e) {
      if ((e as any)?.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }
  async function verify(key: string, file: FinishedFile, object?: Awaited<ReturnType<typeof head>>) {
    object ??= await head(key);
    if (!object || object.ContentLength !== file.bytes || object.ContentType !== 'video/mp4')
      throw new RevideoIntegrityError('ไฟล์ยังมาไม่ครบ กรุณาลองนำเข้าคลิปเดิม');
    // S3-compatible stores do not all expose native SHA-256 in HEAD. Verify the bytes we will serve.
    const response = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, IfMatch: object.ETag })
    );
    if (!response.Body) throw Error('ยังอ่านไฟล์วิดีโอไม่ได้');
    const hash = createHash('sha256');
    let bytes = 0,
      header = Buffer.alloc(0);
    for await (const part of response.Body as AsyncIterable<Uint8Array>) {
      bytes += part.length;
      if (bytes > file.bytes) throw new RevideoIntegrityError('ขนาดไฟล์ไม่ตรงกับคลิปที่เลือก');
      if (header.length < 12) header = Buffer.concat([header, part.subarray(0, 12 - header.length)]);
      hash.update(part);
    }
    if (
      bytes !== file.bytes ||
      hash.digest('hex') !== file.sha256 ||
      header.toString('ascii', 4, 8) !== 'ftyp'
    )
      throw new RevideoIntegrityError('ไฟล์ MP4 ไม่ตรงกับผลงานที่เสร็จแล้วใน Re:Video');
  }
  return {
    async prepare(key, file) {
      const object = await head(key);
      if (object) {
        try {
          await verify(key, file, object);
          return {};
        } catch (e) {
          if (!(e instanceof RevideoIntegrityError)) throw e;
        }
      }
      // Sign the checksum and length. Reusing the URL can only upload the approved bytes.
      const checksum = Buffer.from(file.sha256, 'hex').toString('base64');
      const headers = {
        'content-type': 'video/mp4',
        'content-length': String(file.bytes),
        'x-amz-checksum-sha256': checksum,
      };
      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ContentType: 'video/mp4',
        ContentLength: file.bytes,
        ChecksumSHA256: checksum,
      });
      const upload_url = await getSignedUrl(client, command, {
        expiresIn: 900,
        unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
        signableHeaders: new Set(['content-type', 'content-length']),
      });
      return { upload_url, headers };
    },
    verify,
    async read(key, range) {
      const r = await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
        })
      );
      if (!r.Body) throw Error('ไม่พบไฟล์');
      return r.Body.transformToWebStream();
    },
  };
}

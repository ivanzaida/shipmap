import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import type { ArtifactObjectStore } from '@shipmap/database';
import type { WorkerEnv } from './config/env';

export function createWorkerS3Client(config: WorkerEnv): S3Client {
  return new S3Client({
    endpoint: config.S3_ENDPOINT,
    region: config.S3_REGION,
    forcePathStyle: config.S3_FORCE_PATH_STYLE,
    // Integrity is our own SHA-256 over the stored bytes, never an S3 checksum or ETag.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: {
      accessKeyId: config.S3_ACCESS_KEY_ID,
      secretAccessKey: config.S3_SECRET_ACCESS_KEY,
    },
  });
}

/**
 * The object operations artifact verification needs (ADR 0015). The worker
 * reads artifact bytes only to hash them; it never signs or issues URLs and
 * never serves bytes to anyone (ADR 0003).
 */
export class S3ArtifactObjects implements ArtifactObjectStore {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async size(key: string): Promise<number | null> {
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return head.ContentLength ?? null;
    } catch (error) {
      if (error instanceof NotFound || isNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  async copy(sourceKey: string, destinationKey: string): Promise<void> {
    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: destinationKey,
        CopySource: `${this.bucket}/${sourceKey.split('/').map(encodeURIComponent).join('/')}`,
      }),
    );
  }

  async digest(key: string): Promise<{ size: number; sha256: string }> {
    const object = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const body = object.Body as Readable | undefined;
    if (!body) {
      throw new Error('Object has no body');
    }
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of body) {
      const buffer = chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk));
      size += buffer.length;
      hash.update(buffer);
    }
    return { size, sha256: hash.digest('hex') };
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    (error.$metadata.httpStatusCode === 404 ||
      error.name === 'NotFound' ||
      error.name === 'NoSuchKey')
  );
}

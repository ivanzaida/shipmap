import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  NotFound,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const ARTIFACT_STORAGE = Symbol('ARTIFACT_STORAGE');

export interface StoredObject {
  key: string;
  size: number;
  lastModified: Date;
}

export interface PresignedUpload {
  method: 'PUT';
  url: string;
  headers: Record<string, string>;
  expiresAt: Date;
}

/**
 * The S3 operations the release workflow needs. Integrity decisions use the
 * server's own SHA-256 over stored bytes, never an ETag (ADR 0003).
 */
export interface ArtifactStorage {
  presignUpload(key: string, size: number, ttlSeconds: number, now: Date): Promise<PresignedUpload>;
  /** Short-lived GET URL for a finalized object. */
  presignDownload(
    key: string,
    ttlSeconds: number,
    now: Date,
  ): Promise<{ url: string; expiresAt: Date }>;
  /** Size of the object, or null when it does not exist. */
  size(key: string): Promise<number | null>;
  copy(sourceKey: string, destinationKey: string): Promise<void>;
  /** Streams the object and returns its byte length and SHA-256 (hex). */
  digest(key: string): Promise<{ size: number; sha256: string }>;
  delete(key: string): Promise<void>;
  /** Every object whose key starts with `prefix`, page by page. */
  list(prefix: string): AsyncIterable<StoredObject>;
}

export class S3ArtifactStorage implements ArtifactStorage {
  constructor(
    private readonly client: S3Client,
    /** Client whose endpoint is reachable by uploaders; used only to presign. */
    private readonly presignClient: S3Client,
    private readonly bucket: string,
  ) {}

  async presignUpload(
    key: string,
    size: number,
    ttlSeconds: number,
    now: Date,
  ): Promise<PresignedUpload> {
    const url = await getSignedUrl(
      this.presignClient,
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentLength: size }),
      { expiresIn: ttlSeconds, signableHeaders: new Set(['content-length']) },
    );
    return {
      method: 'PUT',
      url,
      headers: { 'Content-Length': String(size) },
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000),
    };
  }

  async presignDownload(
    key: string,
    ttlSeconds: number,
    now: Date,
  ): Promise<{ url: string; expiresAt: Date }> {
    const url = await getSignedUrl(
      this.presignClient,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: ttlSeconds },
    );
    return { url, expiresAt: new Date(now.getTime() + ttlSeconds * 1000) };
  }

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
      throw new Error(`Object ${key} has no body`);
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

  async *list(prefix: string): AsyncIterable<StoredObject> {
    let continuationToken: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );
      for (const object of page.Contents ?? []) {
        if (object.Key !== undefined && object.LastModified !== undefined) {
          yield { key: object.Key, size: object.Size ?? 0, lastModified: object.LastModified };
        }
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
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

import { createHash, randomUUID } from 'node:crypto';
import {
  BucketAlreadyOwnedByYou,
  CreateBucketCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { createWorkerS3Client, S3ArtifactObjects } from './artifact-objects';
import { parseWorkerEnv } from './config/env';

/** The worker's S3 operations against a real S3-compatible endpoint (local RustFS). */
const endpoint = process.env.TEST_S3_ENDPOINT ?? '';
const bucket = process.env.TEST_S3_BUCKET ?? 'shipmap-test';
const describeS3 = endpoint ? describe : describe.skip;

describeS3('S3ArtifactObjects (ADR 0015)', () => {
  let client: S3Client;
  let objects: S3ArtifactObjects;

  beforeAll(async () => {
    const config = parseWorkerEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://unused:unused@localhost:5432/unused',
      REDIS_URL: 'redis://localhost:6379',
      S3_ENDPOINT: endpoint,
      S3_BUCKET: bucket,
      S3_ACCESS_KEY_ID: process.env.TEST_S3_ACCESS_KEY_ID ?? '',
      S3_SECRET_ACCESS_KEY: process.env.TEST_S3_SECRET_ACCESS_KEY ?? '',
    });
    client = createWorkerS3Client(config);
    objects = new S3ArtifactObjects(client, bucket);
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
    } catch (error) {
      if (
        !(error instanceof BucketAlreadyOwnedByYou) &&
        !(error instanceof Error && error.name === 'BucketAlreadyExists')
      ) {
        throw error;
      }
    }
  });

  afterAll(() => client.destroy());

  it('measures, copies and deletes objects by their own SHA-256', async () => {
    const bytes = Buffer.from('worker verification payload '.repeat(4096));
    const staging = `staging/${randomUUID()}/${randomUUID()}/${randomUUID()}`;
    const copy = `artifacts/${randomUUID()}/${randomUUID()}/${randomUUID()}/${randomUUID()}`;
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: staging, Body: bytes }));

    expect(await objects.size(staging)).toBe(bytes.length);
    await objects.copy(staging, copy);
    expect(await objects.digest(copy)).toEqual({
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });

    await objects.delete(copy);
    await objects.delete(staging);
    expect(await objects.size(copy)).toBeNull();
    expect(await objects.size(staging)).toBeNull();
    await expect(objects.copy(staging, copy)).rejects.toThrow();
  });
});

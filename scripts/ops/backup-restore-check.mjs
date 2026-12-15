// Backup and restore drill for a local Shipmap stack (docs/operations.md).
//
// 1. pg_dump (custom format) of the source database;
// 2. pg_restore into a fresh scratch database `<source>_restore_check`;
// 3. compares row counts of every table and the applied migrations;
// 4. copies every object of the source bucket to `<bucket>-backup-check`,
//    then "restores" it into `<bucket>-restore-check`;
// 5. verifies that every finalized artifact in the restored database exists
//    in the restored bucket with the size and SHA-256 recorded in the database.
//
// Reads the source only; writes only to the *_check database and buckets.
// Usage: node scripts/ops/backup-restore-check.mjs [sourceDatabase] [sourceBucket]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join(repoRoot, 'apps/api/package.json'));
const {
  CopyObjectCommand,
  CreateBucketCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} = require('@aws-sdk/client-s3');

const env = Object.fromEntries(
  readFileSync(join(repoRoot, '.env'), 'utf8')
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
);
const sourceDb = process.argv[2] ?? env.POSTGRES_DB;
const sourceBucket = process.argv[3] ?? env.S3_BUCKET;
const restoreDb = `${sourceDb}_restore_check`;
const backupBucket = `${sourceBucket}-backup-check`;
const restoreBucket = `${sourceBucket}-restore-check`;
const pgUser = env.POSTGRES_USER;

const compose = (args, input) =>
  execFileSync('docker', ['compose', ...args], {
    cwd: repoRoot,
    input,
    maxBuffer: 1024 * 1024 * 1024,
  });
const psql = (database, sql) =>
  compose(['exec', '-T', 'postgres', 'psql', '-U', pgUser, '-d', database, '-At', '-c', sql])
    .toString()
    .trim();

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

// --- PostgreSQL -------------------------------------------------------------
console.log(`Backing up database ${sourceDb} ...`);
const dump = compose(['exec', '-T', 'postgres', 'pg_dump', '-U', pgUser, '-d', sourceDb, '-Fc']);
mkdirSync(join(repoRoot, 'target/tmp'), { recursive: true });
console.log(`  dump size: ${dump.length} bytes`);

psql('postgres', `DROP DATABASE IF EXISTS "${restoreDb}"`);
psql('postgres', `CREATE DATABASE "${restoreDb}"`);
console.log(`Restoring into ${restoreDb} ...`);
compose(
  [
    'exec',
    '-T',
    'postgres',
    'pg_restore',
    '-U',
    pgUser,
    '-d',
    restoreDb,
    '--no-owner',
    '--exit-on-error',
  ],
  dump,
);

const tables = psql(
  sourceDb,
  `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`,
)
  .split('\n')
  .filter(Boolean);
let rows = 0;
for (const table of tables) {
  const a = psql(sourceDb, `SELECT count(*) FROM "${table}"`);
  const b = psql(restoreDb, `SELECT count(*) FROM "${table}"`);
  if (a !== b) fail(`table ${table}: ${a} rows in source, ${b} after restore`);
  rows += Number(a);
}
const migrations = (db) => psql(db, `SELECT name FROM shipmap_migrations ORDER BY id`);
if (migrations(sourceDb) !== migrations(restoreDb)) fail('applied migrations differ after restore');
const triggers = psql(restoreDb, `SELECT count(*) FROM pg_trigger WHERE tgname LIKE 'TRG_%'`);
console.log(
  `  ${tables.length} tables, ${rows} rows identical; migrations identical; ${triggers} guard triggers restored`,
);

// --- Object storage ---------------------------------------------------------
const s3 = new S3Client({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  forcePathStyle: true,
  credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
async function ensureBucket(name) {
  try {
    await s3.send(new CreateBucketCommand({ Bucket: name }));
  } catch (error) {
    if (!['BucketAlreadyOwnedByYou', 'BucketAlreadyExists'].includes(error?.name)) throw error;
  }
}
async function listKeys(bucket) {
  const keys = [];
  let token;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
    );
    for (const object of page.Contents ?? []) keys.push(object.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
}
async function copyAll(from, to, keys) {
  for (const key of keys) {
    await s3.send(
      new CopyObjectCommand({
        Bucket: to,
        Key: key,
        CopySource: `${from}/${key.split('/').map(encodeURIComponent).join('/')}`,
      }),
    );
  }
}
async function digest(bucket, key) {
  const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of object.Body) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, sha256: hash.digest('hex') };
}

console.log(`Backing up bucket ${sourceBucket} -> ${backupBucket} -> ${restoreBucket} ...`);
await ensureBucket(backupBucket);
await ensureBucket(restoreBucket);
const artifactKeys = (await listKeys(sourceBucket)).filter((key) => key.startsWith('artifacts/'));
await copyAll(sourceBucket, backupBucket, artifactKeys);
await copyAll(backupBucket, restoreBucket, artifactKeys);

const artifacts = psql(
  restoreDb,
  `SELECT object_key || ' ' || size_bytes || ' ' || sha256 FROM artifacts WHERE status = 'finalized'`,
)
  .split('\n')
  .filter(Boolean)
  .map((line) => {
    const [key, size, sha256] = line.split(' ');
    return { key, size: Number(size), sha256 };
  });
let verified = 0;
for (const artifact of artifacts) {
  const actual = await digest(restoreBucket, artifact.key).catch(() => null);
  if (!actual) fail(`artifact object ${artifact.key} is missing after restore`);
  if (actual.size !== artifact.size || actual.sha256 !== artifact.sha256) {
    fail(`artifact object ${artifact.key} does not match the restored database`);
  }
  verified += 1;
}
s3.destroy();
console.log(
  `  ${artifactKeys.length} objects copied; ${verified} finalized artifacts verified by size and SHA-256`,
);
console.log('OK: backup and restore drill passed');

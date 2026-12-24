import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { BucketAlreadyOwnedByYou, CreateBucketCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client } from './s3-client';
import {
  TEST_DATABASE_URL,
  TEST_S3,
  startHarness,
  testConfig,
  type Harness,
  type Session,
} from './test-support/integration-harness';

/**
 * M4 end-to-end acceptance: the real API, PostgreSQL and S3-compatible
 * storage, the `shipmap` CLI publishing signed releases and the Rust SDK
 * updating an installation from 1.0.0 to 2.0.0. Opt in with TEST_RUST_E2E=1
 * (needs a Rust toolchain; the first run compiles the binaries).
 */
const enabled =
  TEST_DATABASE_URL !== '' && TEST_S3.endpoint !== '' && process.env.TEST_RUST_E2E === '1';
const describeE2E = enabled ? describe : describe.skip;

const run = promisify(execFile);
const repoRoot = resolve(__dirname, '../../..');
const exe = process.platform === 'win32' ? '.exe' : '';
const cliBinary = join(repoRoot, 'target', 'debug', `shipmap${exe}`);
const clientBinary = join(repoRoot, 'target', 'debug', 'examples', `e2e_update${exe}`);
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function exec(
  file: string,
  args: string[],
  env: Record<string, string>,
): Promise<ProcessResult> {
  try {
    const { stdout, stderr } = await run(file, args, {
      env: { ...process.env, ...env },
      timeout: 120_000,
      windowsHide: true,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === 'number' ? failure.code : -1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

function lastJson(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split(/\r?\n/).pop() ?? '{}';
  return JSON.parse(line) as Record<string, unknown>;
}

describeE2E('M4 end-to-end: CLI publishes, SDK updates v1 to v2', () => {
  let harness: Harness;
  /** Stands in for the worker's artifact verification job (ADR 0015). */
  let stopVerifier: () => Promise<void> = () => Promise.resolve();
  let endpoint: string;
  let appId: string;
  let owner: Session;
  let channelId: string;
  let apiKey: string;
  let publicKey: string;
  const work = mkdtempSync(join(tmpdir(), 'shipmap-e2e-'));
  const keyFile = join(work, 'release.key');
  const installers = new Map<string, Buffer>();
  const notesOf = (version: string) => `## ${version}\n\n- <b>Faster</b> start\n- Темна тема\n`;

  const cli = (args: string[], extra: Record<string, string> = {}) =>
    exec(cliBinary, ['--json', '--allow-insecure-loopback', ...args], {
      SHIPMAP_ENDPOINT: endpoint,
      SHIPMAP_API_KEY: apiKey,
      ...extra,
    });

  async function cliOk(args: string[]): Promise<Record<string, unknown>> {
    const result = await cli(args);
    if (result.code !== 0) {
      throw new Error(
        `shipmap ${args.join(' ')} failed (${result.code}): ${result.stdout} ${result.stderr}`,
      );
    }
    return (lastJson(result.stdout) as { result: Record<string, unknown> }).result;
  }

  /** Release → upload → sign locally → publish → roll out to 100%, all via the CLI. */
  async function shipWithCli(version: string): Promise<string> {
    const installer = Buffer.from(`MSI payload for ${version}\n`.repeat(200), 'utf8');
    installers.set(version, installer);
    const file = join(work, `app-${version}.msi`);
    writeFileSync(file, installer);
    const notes = join(work, `notes-${version}.md`);
    writeFileSync(notes, notesOf(version));
    const release = await cliOk([
      'release',
      'create',
      '--app',
      appId,
      '--version',
      version,
      '--notes-file',
      notes,
    ]);
    const releaseId = String(release.id);
    const uploaded = await cliOk([
      'artifact',
      'upload',
      '--release',
      releaseId,
      '--platform',
      'windows',
      '--arch',
      'x86_64',
      '--type',
      'msi',
      file,
    ]);
    expect(uploaded).toMatchObject({ status: 'finalized', sha256: sha256(installer) });
    const published = await cliOk([
      'release',
      'publish',
      '--release',
      releaseId,
      '--app',
      appId,
      '--version',
      version,
      '--signing-key',
      keyFile,
      '--artifact',
      `windows/x86_64/msi=${file}`,
    ]);
    expect(published).toMatchObject({ status: 'published' });
    const rollout = await cliOk([
      'rollout',
      'start',
      '--channel',
      channelId,
      '--release',
      releaseId,
      '--percentage',
      '10000',
    ]);
    expect(rollout).toMatchObject({ status: 'completed' });
    return releaseId;
  }

  const client = (
    dataDir: string,
    currentVersion: string,
    endpointOverride = endpoint,
    extra: Record<string, string> = {},
  ) =>
    exec(clientBinary, [], {
      SHIPMAP_ENDPOINT: endpointOverride,
      SHIPMAP_APP_ID: appId,
      SHIPMAP_PUBLIC_KEY: publicKey,
      SHIPMAP_DATA_DIR: dataDir,
      SHIPMAP_CURRENT_VERSION: currentVersion,
      ...extra,
    });

  beforeAll(async () => {
    const build = await exec(
      'cargo',
      [
        'build',
        '-p',
        'shipmap-cli',
        '-p',
        'shipmap-sdk',
        '--bin',
        'shipmap',
        '--example',
        'e2e_update',
      ],
      {},
    );
    if (build.code !== 0) {
      throw new Error(`cargo build failed: ${build.stderr}`);
    }

    const s3 = createS3Client(testConfig());
    try {
      await s3.send(new CreateBucketCommand({ Bucket: TEST_S3.bucket }));
    } catch (error) {
      if (
        !(error instanceof BucketAlreadyOwnedByYou) &&
        !(error instanceof Error && error.name === 'BucketAlreadyExists')
      ) {
        throw error;
      }
    } finally {
      s3.destroy();
    }

    harness = await startHarness();
    stopVerifier = harness.startArtifactVerifier();
    await harness.app.listen(0, '127.0.0.1');
    const address = harness.app.getHttpServer().address() as AddressInfo;
    endpoint = `http://127.0.0.1:${address.port}`;

    await harness.createUser('owner@example.test');
    owner = await harness.login('owner@example.test');
    const orgId = (
      (
        await harness
          .as(owner)
          .post('/v1/organizations', { slug: 'acme', name: 'Acme' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const app = (
      await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/applications`, { slug: 'desk', name: 'Desk' })
        .expect(201)
    ).body as {
      id: string;
      defaultChannelId: string;
    };
    appId = app.id;
    channelId = app.defaultChannelId;
    apiKey = (
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/api-keys`, {
            name: 'ci',
            scopes: ['releases.read', 'releases.write', 'releases.publish'],
            expiresInDays: 1,
          })
          .expect(201)
      ).body as { secret: string }
    ).secret;

    const generated = await exec(cliBinary, ['--json', 'key', 'generate', '--out', keyFile], {});
    expect(generated.code).toBe(0);
    publicKey = String(
      (lastJson(generated.stdout) as { result: { publicKey: string } }).result.publicKey,
    );
    expect(generated.stdout).not.toContain(readFileSync(keyFile, 'utf8').trim());
    await harness
      .as(owner)
      .post(`/v1/applications/${appId}/signing-keys`, { name: 'release', publicKey })
      .expect(201);
  }, 900_000);

  afterAll(async () => {
    await stopVerifier();
    await harness?.close();
  });

  it('updates a 1.0.0 installation to the signed 2.0.0 release and confirms it on the next launch', async () => {
    await shipWithCli('1.0.0');
    await shipWithCli('2.0.0');
    const dataDir = mkdtempSync(join(work, 'client-'));

    const first = lastJson((await client(dataDir, '1.0.0')).stdout);
    expect(first).toMatchObject({
      result: 'installed',
      version: '2.0.0',
      // From the publisher's file through the CLI, API and SDK, unchanged.
      notes: notesOf('2.0.0'),
      launch: { kind: 'none' },
    });
    expect(
      readFileSync(join(dataDir, 'installed.bin')).equals(
        installers.get('2.0.0') ?? Buffer.alloc(0),
      ),
    ).toBe(true);

    // The application restarts as 2.0.0: the attempt is confirmed and no
    // downgrade to 1.0.0 is offered.
    const second = lastJson((await client(dataDir, '2.0.0')).stdout);
    expect(second).toMatchObject({
      result: 'no_update',
      status: 'up_to_date',
      launch: { kind: 'succeeded', attemptId: first.attemptId, version: '2.0.0' },
    });
  }, 300_000);

  it('never lets bytes replaced in storage reach the installer', async () => {
    const releaseId = await shipWithCli('3.0.0');
    const objectKey = (
      (await harness.dataSource.query(`SELECT object_key FROM artifacts WHERE release_id = $1`, [
        releaseId,
      ])) as { object_key: string }[]
    )[0]?.object_key;
    expect(objectKey).toBeDefined();
    // A malicious storage/CDN swaps the published object.
    const evil = Buffer.from(installers.get('3.0.0') ?? Buffer.alloc(0));
    evil[100] = (evil[100] ?? 0) ^ 0xff;
    const s3 = createS3Client(testConfig());
    try {
      await s3.send(new PutObjectCommand({ Bucket: TEST_S3.bucket, Key: objectKey, Body: evil }));
    } finally {
      s3.destroy();
    }

    const dataDir = mkdtempSync(join(work, 'client-'));
    const result = lastJson((await client(dataDir, '2.0.0')).stdout);
    expect(result).toMatchObject({
      result: 'rejected',
      version: '3.0.0',
      installerReceivedBytes: false,
    });
    expect(String(result.error)).toMatch(/SHA-256/);
    expect(existsSync(join(dataDir, 'installed.bin'))).toBe(false);
  }, 300_000);

  it('reports an unreachable server quickly instead of hanging', async () => {
    const started = Date.now();
    const result = lastJson(
      (await client(mkdtempSync(join(work, 'client-')), '1.0.0', 'http://127.0.0.1:9')).stdout,
    );
    expect(result).toMatchObject({ result: 'error' });
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('exits with stable codes and never publishes with an unregistered key', async () => {
    const otherKey = join(work, 'other.key');
    expect((await exec(cliBinary, ['--json', 'key', 'generate', '--out', otherKey], {})).code).toBe(
      0,
    );
    const release = await cliOk(['release', 'create', '--app', appId, '--version', '4.0.0']);
    const file = join(work, 'app-4.0.0.msi');
    writeFileSync(file, Buffer.from('4.0.0 payload'));
    await cliOk([
      'artifact',
      'upload',
      '--release',
      String(release.id),
      '--platform',
      'windows',
      '--arch',
      'x86_64',
      '--type',
      'msi',
      file,
    ]);
    const rejected = await cli([
      'release',
      'publish',
      '--release',
      String(release.id),
      '--app',
      appId,
      '--version',
      '4.0.0',
      '--signing-key',
      otherKey,
      '--artifact',
      `windows/x86_64/msi=${file}`,
    ]);
    expect(rejected.code).toBe(3);
    expect(lastJson(rejected.stdout)).toMatchObject({ ok: false, code: 'unknown_signing_key' });

    const missingKey = await exec(
      cliBinary,
      ['--json', 'release', 'show', '--release', String(release.id)],
      {
        SHIPMAP_ENDPOINT: endpoint,
        SHIPMAP_API_KEY: '',
      },
    );
    expect(missingKey.code).toBe(2);
    const unreachable = await exec(
      cliBinary,
      ['--json', '--allow-insecure-loopback', 'release', 'show', '--release', String(release.id)],
      {
        SHIPMAP_ENDPOINT: 'http://127.0.0.1:9',
        SHIPMAP_API_KEY: apiKey,
      },
    );
    expect(unreachable.code).toBe(4);
    expect(unreachable.stdout + unreachable.stderr).not.toContain(apiKey);
  }, 300_000);

  it('waits for artifact verification within a bound, and publish waits for it too', async () => {
    await stopVerifier();
    const release = await cliOk(['release', 'create', '--app', appId, '--version', '5.0.0']);
    const releaseId = String(release.id);
    const file = join(work, 'app-5.0.0.msi');
    writeFileSync(file, Buffer.from('5.0.0 payload'));
    // No worker runs: the upload is accepted but never verified in time.
    const started = Date.now();
    const timedOut = await cli([
      'artifact',
      'upload',
      '--release',
      releaseId,
      '--platform',
      'windows',
      '--arch',
      'x86_64',
      '--type',
      'msi',
      '--verify-timeout',
      '2',
      '--poll-interval',
      '1',
      file,
    ]);
    expect(timedOut.code).toBe(4);
    expect(timedOut.stderr).toMatch(/did not finish within 2 s/);
    expect(Date.now() - started).toBeLessThan(30_000);
    const shown = await cliOk(['release', 'show', '--release', releaseId]);
    expect(shown.artifacts).toEqual([expect.objectContaining({ status: 'verifying' })]);

    // Once a worker verifies it, publish (which waits first) succeeds.
    stopVerifier = harness.startArtifactVerifier();
    const published = await cliOk([
      'release',
      'publish',
      '--release',
      releaseId,
      '--app',
      appId,
      '--version',
      '5.0.0',
      '--signing-key',
      keyFile,
      '--artifact',
      `windows/x86_64/msi=${file}`,
    ]);
    expect(published).toMatchObject({ status: 'published' });
  }, 300_000);

  it('enrolls into a private channel with a token and shows up in the offer funnel', async () => {
    const pilot = (
      (
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/channels`, { slug: 'pilot', name: 'Pilot' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const v2 = (
      (await harness.dataSource.query(
        `SELECT id FROM releases WHERE application_id = $1 AND version = '2.0.0'`,
        [appId],
      )) as { id: string }[]
    )[0]?.id;
    expect(v2).toBeDefined();
    await harness
      .as(apiKey)
      .post(`/v1/channels/${pilot}/rollouts`, { releaseId: v2, percentageBps: 10000 })
      .expect(201);
    const { token } = (
      await harness
        .as(owner)
        .post(`/v1/channels/${pilot}/enrollment-tokens`, { name: 'Pilot', maxUses: 1 })
        .expect(201)
    ).body as { token: string };

    const dataDir = mkdtempSync(join(work, 'client-'));
    const enrolled = { SHIPMAP_ENROLLMENT_TOKEN: token };
    const first = await client(dataDir, '1.0.0', endpoint, enrolled);
    expect(lastJson(first.stdout)).toMatchObject({ result: 'installed', version: '2.0.0' });
    expect(first.stdout + first.stderr).not.toContain(token);
    expect(readFileSync(join(dataDir, 'shipmap-state.json'), 'utf8')).not.toContain(token);
    const second = lastJson((await client(dataDir, '2.0.0', endpoint, enrolled)).stdout);
    expect(second).toMatchObject({ result: 'no_update', launch: { kind: 'succeeded' } });

    const installations = (
      await harness
        .as(owner)
        .get(`/v1/applications/${appId}/installations?channelId=${pilot}`)
        .expect(200)
    ).body as { items: { enrollmentTokenId: string | null }[] };
    expect(installations.items).toHaveLength(1);
    expect(installations.items[0]?.enrollmentTokenId).not.toBeNull();
    // Both installations that were offered 2.0.0 (here and in the first test) installed it.
    const funnel = (
      await harness
        .as(owner)
        .get(`/v1/applications/${appId}/metrics/funnel?releaseId=${v2}`)
        .expect(200)
    ).body as { offered: number; started: number; succeeded: number };
    expect(funnel).toMatchObject({ offered: 2, started: 2, succeeded: 2 });
    // The single-use token is spent: another fresh installation is refused.
    const refused = lastJson(
      (await client(mkdtempSync(join(work, 'client-')), '1.0.0', endpoint, enrolled)).stdout,
    );
    expect(refused).toMatchObject({ result: 'error' });
    expect(String(refused.error)).toContain('invalid_enrollment_token');
  }, 300_000);
});

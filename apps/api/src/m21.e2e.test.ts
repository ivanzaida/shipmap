import { execFile } from 'node:child_process';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
import { canonicalHeadBytes, formatHeadTimestamp } from '@shipmap/domain';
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
 * ADR 0021 end-to-end: the real API, PostgreSQL and S3, the `shipmap` CLI
 * signing channel heads with a freshness key, and the Rust SDK with
 * `FreshnessPolicy::Enforce` updating only within them and refusing missing,
 * expired and rolled-back heads and offers outside the head. Opt in with
 * TEST_RUST_E2E=1 (needs a Rust toolchain).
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
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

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

describeE2E('M21 end-to-end: CLI signs channel heads, an enforcing SDK trusts only them', () => {
  let harness: Harness;
  let stopVerifier: () => Promise<void> = () => Promise.resolve();
  let endpoint: string;
  let appId: string;
  let owner: Session;
  let stableId: string;
  let apiKey: string;
  let releasePublicKey: string;
  let freshnessPublicKey: string;
  let freshnessKeyId: string;
  const work = mkdtempSync(join(tmpdir(), 'shipmap-e2e-heads-'));
  const releaseKeyFile = join(work, 'release.key');
  const freshnessKeyFile = join(work, 'freshness.key');
  /** The signer state every signing command shares (ADR 0021). */
  const headStateFile = join(work, 'head-state.json');
  const installers = new Map<string, Buffer>();
  /** An enforcing installation that follows the whole story. */
  const enforcingDir = mkdtempSync(join(work, 'enforcing-'));

  const cli = (args: string[]) =>
    exec(cliBinary, ['--json', '--allow-insecure-loopback', ...args], {
      SHIPMAP_ENDPOINT: endpoint,
      SHIPMAP_API_KEY: apiKey,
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

  const client = (
    dataDir: string,
    currentVersion: string,
    freshness: 'off' | 'monitor' | 'enforce',
    channel = 'stable',
  ) =>
    exec(clientBinary, [], {
      SHIPMAP_ENDPOINT: endpoint,
      SHIPMAP_APP_ID: appId,
      SHIPMAP_PUBLIC_KEY: releasePublicKey,
      SHIPMAP_DATA_DIR: dataDir,
      SHIPMAP_CURRENT_VERSION: currentVersion,
      SHIPMAP_E2E_CHANNEL: channel,
      SHIPMAP_E2E_FRESHNESS: freshness,
      SHIPMAP_E2E_FRESHNESS_KEY: freshnessPublicKey,
    }).then((result) => lastJson(result.stdout));

  const headArgs = (command: 'sign' | 'refresh', state = headStateFile) => [
    'head',
    command,
    '--app',
    appId,
    '--channel',
    'stable',
    '--key',
    freshnessKeyFile,
    '--release-key',
    releasePublicKey,
    '--expires-in',
    '14d',
    '--state',
    state,
  ];

  /** Create, upload and publish with the CLI; optionally sign the head too. */
  async function publishWithCli(version: string, signHead: boolean): Promise<string> {
    const installer = Buffer.from(`MSI payload for ${version}\n`.repeat(200), 'utf8');
    installers.set(version, installer);
    const file = join(work, `app-${version}.msi`);
    writeFileSync(file, installer);
    const release = await cliOk(['release', 'create', '--app', appId, '--version', version]);
    const releaseId = String(release.id);
    await cliOk([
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
      releaseKeyFile,
      '--artifact',
      `windows/x86_64/msi=${file}`,
      ...(signHead
        ? [
            '--sign-head',
            '--channel',
            'stable',
            '--freshness-key',
            freshnessKeyFile,
            '--head-state',
            headStateFile,
          ]
        : []),
    ]);
    if (signHead) {
      expect(published).toMatchObject({ release: { status: 'published' } });
    } else {
      expect(published).toMatchObject({ status: 'published' });
    }
    return releaseId;
  }

  async function rollOut(releaseId: string, channel = stableId): Promise<void> {
    const rollout = await cliOk([
      'rollout',
      'start',
      '--channel',
      channel,
      '--release',
      releaseId,
      '--percentage',
      '10000',
    ]);
    expect(rollout).toMatchObject({ status: 'completed' });
  }

  async function storedSequences(): Promise<number[]> {
    const rows = (await harness.dataSource.query(
      `SELECT sequence FROM channel_heads WHERE channel_id = $1 ORDER BY sequence`,
      [stableId],
    )) as { sequence: string }[];
    return rows.map((row) => Number(row.sequence));
  }

  async function setMode(mode: 'off' | 'monitor' | 'enforce'): Promise<void> {
    await harness.as(owner).patch(`/v1/applications/${appId}`, { freshnessMode: mode }).expect(200);
  }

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
    ).body as { id: string; defaultChannelId: string };
    appId = app.id;
    stableId = app.defaultChannelId;
    await harness
      .as(owner)
      .post(`/v1/applications/${appId}/channels`, {
        slug: 'beta',
        name: 'Beta',
        visibility: 'public',
      })
      .expect(201);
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

    const generate = async (file: string) => {
      const generated = await exec(cliBinary, ['--json', 'key', 'generate', '--out', file], {});
      expect(generated.code).toBe(0);
      return (lastJson(generated.stdout) as { result: { publicKey: string; keyId: string } })
        .result;
    };
    releasePublicKey = (await generate(releaseKeyFile)).publicKey;
    const freshness = await generate(freshnessKeyFile);
    freshnessPublicKey = freshness.publicKey;
    freshnessKeyId = freshness.keyId;
    await harness
      .as(owner)
      .post(`/v1/applications/${appId}/signing-keys`, {
        name: 'release',
        publicKey: releasePublicKey,
      })
      .expect(201);
    await harness
      .as(owner)
      .post(`/v1/applications/${appId}/signing-keys`, {
        name: 'freshness',
        publicKey: freshnessPublicKey,
        purpose: 'freshness',
      })
      .expect(201);
  }, 900_000);

  afterAll(async () => {
    await stopVerifier();
    await harness?.close();
  });

  it('updates an enforcing installation only through heads the CLI signed', async () => {
    await rollOut(await publishWithCli('1.0.0', false));
    // The first head needs --first-head; the CLI signs what it verified
    // itself: sequence 1, listing 1.0.0.
    const unasked = await cli(headArgs('sign'));
    expect(unasked.code).toBe(3);
    const signed = await cliOk([...headArgs('sign'), '--first-head']);
    expect(signed).toMatchObject({ sequence: 1 });
    await setMode('enforce');
    const shown = await cliOk(['head', 'show', '--app', appId, '--channel', 'stable']);
    expect(shown).toMatchObject({ inSync: true, freshnessMode: 'enforce' });

    // 2.0.0 is rolled out to 100% but not yet in the head: nothing is offered.
    const v2 = await publishWithCli('2.0.0', false);
    await rollOut(v2);
    const waiting = await client(enforcingDir, '1.0.0', 'enforce');
    expect(waiting).toMatchObject({
      result: 'no_update',
      status: 'up_to_date',
      freshness: { kind: 'verified', sequence: 1 },
    });

    // A refresh adds a release only when asked to; now it is offered.
    const refreshed = await cliOk([...headArgs('refresh'), '--add', v2]);
    expect(refreshed).toMatchObject({ sequence: 2 });
    const installed = await client(enforcingDir, '1.0.0', 'enforce');
    expect(installed).toMatchObject({
      result: 'installed',
      version: '2.0.0',
      freshness: { kind: 'verified', sequence: 2 },
    });
    expect(
      readFileSync(join(enforcingDir, 'installed.bin')).equals(
        installers.get('2.0.0') ?? Buffer.alloc(0),
      ),
    ).toBe(true);
    const confirmed = await client(enforcingDir, '2.0.0', 'enforce');
    expect(confirmed).toMatchObject({
      result: 'no_update',
      status: 'up_to_date',
      launch: { kind: 'succeeded', version: '2.0.0' },
    });

    // `release publish --sign-head` publishes, promotes and signs in one go.
    await rollOut(await publishWithCli('3.0.0', true));
    expect(await storedSequences()).toEqual([1, 2, 3]);
    expect(await client(enforcingDir, '2.0.0', 'enforce')).toMatchObject({
      result: 'installed',
      version: '3.0.0',
      freshness: { kind: 'verified', sequence: 3 },
    });
  }, 600_000);

  it('refuses a missing head, an offer outside the head, a replayed older head and an expired head', async () => {
    // No head in beta: an enforcing build pinned to beta trusts no answer;
    // a build without a policy is unaffected.
    const beta = mkdtempSync(join(work, 'beta-'));
    expect(await client(beta, '1.0.0', 'enforce', 'beta')).toMatchObject({
      result: 'metadata_stale',
      reason: 'head_missing',
    });
    expect(
      await client(mkdtempSync(join(work, 'beta-off-')), '1.0.0', 'off', 'beta'),
    ).toMatchObject({ result: 'no_update', status: 'up_to_date' });

    // A server that ignores the head (here: mode off) offers 4.0.0, which no
    // head lists: the enforcing SDK refuses it, the policy-free one installs.
    await setMode('off');
    await rollOut(await publishWithCli('4.0.0', false));
    expect(await client(mkdtempSync(join(work, 'outside-')), '3.0.0', 'enforce')).toMatchObject({
      result: 'metadata_stale',
      reason: 'offer_not_in_head',
    });
    expect(await client(mkdtempSync(join(work, 'off-')), '3.0.0', 'off')).toMatchObject({
      result: 'installed',
      version: '4.0.0',
    });
    expect(await client(mkdtempSync(join(work, 'monitor-')), '3.0.0', 'monitor')).toMatchObject({
      result: 'installed',
      version: '4.0.0',
      freshness: { kind: 'failed', reason: 'offer_not_in_head' },
    });

    // A compromised server replays head 2 to an installation that saw 3.
    await harness.dataSource.query(
      `DELETE FROM channel_heads WHERE channel_id = $1 AND sequence = 3`,
      [stableId],
    );
    expect(await client(enforcingDir, '3.0.0', 'enforce')).toMatchObject({
      result: 'metadata_stale',
      reason: 'head_rollback',
    });
    // The publisher's signing job, which stored 3, will not sign on from 2:
    // otherwise it would re-sign an old set with a higher sequence.
    const steered = await cli(headArgs('refresh'));
    expect(steered.code).toBe(3);
    expect(steered.stderr).toContain('older head is being replayed');
    expect(await storedSequences()).toEqual([1, 2]);

    // A correctly signed head that expired (stored directly, as a server that
    // keeps serving a stale head would): refused, nothing installed.
    const seed = Buffer.from(readFileSync(freshnessKeyFile, 'utf8').trim(), 'base64url');
    const privateKey = createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
      format: 'der',
      type: 'pkcs8',
    });
    const issued = Math.floor(Date.now() / 1000) - 30 * 86_400;
    const document = canonicalHeadBytes({
      schema: 'shipmap.head.v1',
      applicationId: appId,
      channel: 'stable',
      sequence: 50,
      issuedAt: formatHeadTimestamp(issued),
      expiresAt: formatHeadTimestamp(issued + 14 * 86_400),
      releases: [],
    });
    const organizationId = (
      (await harness.dataSource.query(`SELECT organization_id FROM applications WHERE id = $1`, [
        appId,
      ])) as { organization_id: string }[]
    )[0]?.organization_id;
    await harness.dataSource.query(
      `INSERT INTO channel_heads (organization_id, application_id, channel_id, channel_slug, sequence,
         document, document_sha256, signatures, release_ids, issued_at, expires_at,
         created_by_type, created_by_id)
       VALUES ($1, $2, $3, 'stable', 50, $4, $5, $6::jsonb, '{}', $7, $8, 'api_key', $9)`,
      [
        organizationId,
        appId,
        stableId,
        document,
        sha256(document),
        JSON.stringify([
          {
            keyId: freshnessKeyId,
            signature: sign(null, document, privateKey).toString('base64url'),
          },
        ]),
        new Date(issued * 1000),
        new Date((issued + 14 * 86_400) * 1000),
        appId,
      ],
    );
    expect(await client(mkdtempSync(join(work, 'expired-')), '3.0.0', 'enforce')).toMatchObject({
      result: 'metadata_stale',
      reason: 'head_expired',
    });
    // A signer with no record of the channel does not sign on from an
    // expired head unless told to after checking it.
    const fresh = join(work, 'fresh-state.json');
    const stale = await cli(headArgs('refresh', fresh));
    expect(stale.code).toBe(3);
    expect(stale.stderr).toContain('--accept-current-head');
    expect(await cliOk([...headArgs('refresh', fresh), '--accept-current-head'])).toMatchObject({
      sequence: 51,
    });
  }, 600_000);
});

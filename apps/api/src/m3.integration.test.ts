import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
import {
  canonicalJson,
  cohortBucket,
  decodePublicKey,
  decodeSignature,
  signingKeyId,
  verifyManifestSignature,
} from '@shipmap/domain';
import request from 'supertest';
import { createS3Client } from './s3-client';
import {
  TEST_DATABASE_URL,
  TEST_S3,
  startHarness,
  testConfig,
  type Harness,
  type Session,
} from './test-support/integration-harness';

const enabled = TEST_DATABASE_URL !== '' && TEST_S3.endpoint !== '';
const describeIntegration = enabled ? describe : describe.skip;

const REGISTRATION_LIMIT = 60;
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

interface CheckBody {
  status: string;
  releaseId?: string;
  rolloutId?: string | null;
  version?: string;
  manifest?: string;
  signature?: string;
  keyId?: string;
  artifact?: { size: number; sha256: string };
  downloadUrl?: string;
  currentReleaseRevoked?: boolean;
}

interface Client {
  id: string;
  credential: string;
}

describeIntegration('M3 client protocol and manual rollouts (HTTP + PostgreSQL + S3)', () => {
  let harness: Harness;
  let alice: Session;
  let bob: Session;
  let orgId: string;
  let appId: string;
  let stable: string;
  let beta: string;
  let internal: string;
  let ciKey: string;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyB64 = publicKey.export({ format: 'jwk' }).x ?? '';
  const rawPublicKey = decodePublicKey(publicKeyB64);
  if (!rawPublicKey) {
    throw new Error('test key does not decode');
  }
  const keyId = signingKeyId(rawPublicKey);
  const installers = new Map<string, Buffer>();

  const ci = () => harness.as(ciKey);
  const client = (c: Client | string) => harness.as(typeof c === 'string' ? c : c.credential);

  async function register(
    version: string,
    extra: Record<string, unknown> = {},
    application = appId,
  ): Promise<Client> {
    const response = await request(harness.server)
      .post('/v1/client/installations')
      .send({
        applicationId: application,
        platform: 'windows',
        arch: 'x86_64',
        packageType: 'msi',
        currentVersion: version,
        ...extra,
      })
      .expect(201);
    const body = response.body as { installationId: string; credential: string };
    return { id: body.installationId, credential: body.credential };
  }

  async function check(
    c: Client,
    currentVersion: string,
    extra: Record<string, unknown> = {},
  ): Promise<CheckBody> {
    const response = await client(c)
      .post('/v1/client/updates/check', { currentVersion, ...extra })
      .expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    return response.body as CheckBody;
  }

  /** Creates, uploads, finalizes, signs and publishes a Windows MSI release. */
  async function publish(version: string, application = appId, notes = ''): Promise<string> {
    const releaseId = (
      (await ci().post(`/v1/applications/${application}/releases`, { version, notes }).expect(201))
        .body as { id: string }
    ).id;
    const bytes = Buffer.from(`installer ${version} `.repeat(40), 'utf8');
    installers.set(version, bytes);
    const prepared = (
      await ci()
        .post(`/v1/releases/${releaseId}/artifacts/uploads`, {
          platform: 'windows',
          arch: 'x86_64',
          packageType: 'msi',
          size: bytes.length,
          sha256: sha256(bytes),
        })
        .expect(201)
    ).body as { artifact: { id: string }; upload: { url: string } };
    expect((await fetch(prepared.upload.url, { method: 'PUT', body: bytes })).status).toBe(200);
    await ci().post(`/v1/artifacts/${prepared.artifact.id}/finalize`).expect(202);
    await harness.verifyArtifacts();
    const manifest = Buffer.from(
      canonicalJson({
        schema: 'shipmap.manifest.v1',
        applicationId: application,
        releaseId,
        version,
        issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        artifacts: [
          {
            platform: 'windows',
            arch: 'x86_64',
            packageType: 'msi',
            size: bytes.length,
            sha256: sha256(bytes),
          },
        ],
      }),
    );
    await ci()
      .post(`/v1/releases/${releaseId}/publish`, {
        manifest: manifest.toString('base64url'),
        signature: sign(null, manifest, privateKey).toString('base64url'),
        keyId,
      })
      .expect(200);
    return releaseId;
  }

  async function startRollout(
    channel: string,
    releaseId: string,
    percentageBps: number,
  ): Promise<{ id: string; status: string }> {
    return (
      await ci().post(`/v1/channels/${channel}/rollouts`, { releaseId, percentageBps }).expect(201)
    ).body as {
      id: string;
      status: string;
    };
  }

  async function saltOf(rolloutId: string): Promise<string> {
    const rows = (await harness.dataSource.query(`SELECT cohort_salt FROM rollouts WHERE id = $1`, [
      rolloutId,
    ])) as { cohort_salt: string }[];
    return rows[0]?.cohort_salt ?? '';
  }

  async function baselineOf(channel: string): Promise<string | null> {
    const body = (await ci().get(`/v1/channels/${channel}/distribution`).expect(200)).body as {
      baseline: { version: string } | null;
    };
    return body.baseline?.version ?? null;
  }

  beforeAll(async () => {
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

    harness = await startHarness(
      testConfig({ REGISTRATION_RATE_LIMIT_PER_HOUR: REGISTRATION_LIMIT }),
    );
    await harness.createUser('owner@example.test');
    await harness.createUser('other@example.test');
    alice = await harness.login('owner@example.test');
    bob = await harness.login('other@example.test');
    orgId = (
      (
        await harness
          .as(alice)
          .post('/v1/organizations', { slug: 'acme', name: 'Acme' })
          .expect(201)
      ).body as { id: string }
    ).id;
    const app = (
      await harness
        .as(alice)
        .post(`/v1/organizations/${orgId}/applications`, { slug: 'desk', name: 'Desk' })
        .expect(201)
    ).body as {
      id: string;
      defaultChannelId: string;
    };
    appId = app.id;
    stable = app.defaultChannelId;
    beta = (
      (
        await harness
          .as(alice)
          .post(`/v1/applications/${appId}/channels`, {
            slug: 'beta',
            name: 'Beta',
            visibility: 'public',
          })
          .expect(201)
      ).body as { id: string }
    ).id;
    internal = (
      (
        await harness
          .as(alice)
          .post(`/v1/applications/${appId}/channels`, { slug: 'internal', name: 'Internal' })
          .expect(201)
      ).body as { id: string }
    ).id;
    await harness
      .as(alice)
      .post(`/v1/applications/${appId}/signing-keys`, { name: 'release', publicKey: publicKeyB64 })
      .expect(201);
    ciKey = (
      (
        await harness
          .as(alice)
          .post(`/v1/applications/${appId}/api-keys`, {
            name: 'ci',
            scopes: ['releases.read', 'releases.write', 'releases.publish'],
            expiresInDays: 30,
          })
          .expect(201)
      ).body as { secret: string }
    ).secret;
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  afterEach(() => {
    harness.clock.reset();
  });

  describe('registration and client credentials', () => {
    it('registers into the default channel or a public channel only', async () => {
      const response = await request(harness.server)
        .post('/v1/client/installations')
        .send({
          applicationId: appId,
          platform: 'windows',
          arch: 'x86_64',
          packageType: 'msi',
          currentVersion: '0.1.0',
        })
        .expect(201);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toMatchObject({ channel: { id: stable, slug: 'stable' } });
      expect((response.body as { credential: string }).credential).toMatch(
        /^smi_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/,
      );

      const betaClient = await register('0.1.0', { channel: 'beta' });
      const installations = (
        await harness.as(alice).get(`/v1/applications/${appId}/installations?limit=100`).expect(200)
      ).body as {
        items: { id: string; channelId: string }[];
      };
      expect(installations.items.find((i) => i.id === betaClient.id)?.channelId).toBe(beta);

      for (const channel of ['internal', 'does-not-exist']) {
        const denied = await request(harness.server)
          .post('/v1/client/installations')
          .send({
            applicationId: appId,
            platform: 'windows',
            arch: 'x86_64',
            packageType: 'msi',
            currentVersion: '0.1.0',
            channel,
          })
          .expect(422);
        expect(denied.body).toMatchObject({ code: 'channel_not_selectable' });
      }
    });

    it('rejects invalid versions, unknown applications and disabled registration', async () => {
      const body = {
        applicationId: appId,
        platform: 'windows',
        arch: 'x86_64',
        packageType: 'msi',
        currentVersion: 'v1',
      };
      await request(harness.server).post('/v1/client/installations').send(body).expect(400);
      await request(harness.server)
        .post('/v1/client/installations')
        .send({
          ...body,
          currentVersion: '1.0.0',
          applicationId: '00000000-0000-4000-8000-000000000000',
        })
        .expect(404);
      const closed = (
        (
          await harness
            .as(alice)
            .post(`/v1/organizations/${orgId}/applications`, {
              slug: 'closed',
              name: 'Closed',
              registrationEnabled: false,
            })
            .expect(201)
        ).body as { id: string }
      ).id;
      const denied = await request(harness.server)
        .post('/v1/client/installations')
        .send({ ...body, currentVersion: '1.0.0', applicationId: closed })
        .expect(403);
      expect(denied.body).toMatchObject({ code: 'registration_disabled' });
    });

    it('rate limits registration per client and application', async () => {
      const limited = (
        (
          await harness
            .as(alice)
            .post(`/v1/organizations/${orgId}/applications`, { slug: 'limited', name: 'Limited' })
            .expect(201)
        ).body as { id: string }
      ).id;
      for (let i = 0; i < REGISTRATION_LIMIT; i += 1) {
        await register('1.0.0', {}, limited);
      }
      const response = await request(harness.server)
        .post('/v1/client/installations')
        .send({
          applicationId: limited,
          platform: 'windows',
          arch: 'x86_64',
          packageType: 'msi',
          currentVersion: '1.0.0',
        })
        .expect(429);
      expect(response.body).toMatchObject({ code: 'rate_limited' });
      // Clients learn when the per-IP window ends (ADR 0016).
      const retryAfter = Number(response.headers['retry-after']);
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(3600);
    });

    it('keeps client and administrative credentials apart', async () => {
      const c = await register('1.0.0');
      await request(harness.server)
        .post('/v1/client/updates/check')
        .send({ currentVersion: '1.0.0' })
        .expect(401);
      const asUser = await harness
        .as(alice)
        .post('/v1/client/updates/check', { currentVersion: '1.0.0' })
        .expect(403);
      expect(asUser.body).toMatchObject({ code: 'installation_credentials_required' });
      await ci().post('/v1/client/updates/check', { currentVersion: '1.0.0' }).expect(403);
      const onAdmin = await client(c).get(`/v1/applications/${appId}`).expect(403);
      expect(onAdmin.body).toMatchObject({ code: 'user_credentials_required' });
      await client(c).get(`/v1/applications/${appId}/releases`).expect(403);
      await client(`${c.credential.slice(0, -1)}${c.credential.endsWith('A') ? 'B' : 'A'}`)
        .post('/v1/client/updates/check', { currentVersion: '1.0.0' })
        .expect(401);
    });

    it('validates the declared target against the registration', async () => {
      const c = await register('1.0.0');
      const response = await client(c)
        .post('/v1/client/updates/check', { currentVersion: '1.0.0', platform: 'linux' })
        .expect(400);
      expect(response.body).toMatchObject({ code: 'validation_failed' });
      expect(
        (await check(c, '1.0.0', { platform: 'windows', arch: 'x86_64', packageType: 'msi' }))
          .status,
      ).toBe('up_to_date');
    });
  });

  describe('rollouts and update selection', () => {
    const fleet: Client[] = [];
    let v100: string;
    let v110: string;

    beforeAll(async () => {
      for (let i = 0; i < 20; i += 1) {
        fleet.push(await register('0.9.0'));
      }
    });

    it('reports up_to_date when the channel has nothing', async () => {
      expect(await check(fleet[0] as Client, '0.9.0')).toEqual({ status: 'up_to_date' });
    });

    it('makes a release the baseline at 100% and serves signed, downloadable offers', async () => {
      const notes = '## New\n\n- <b>Faster</b> start\n- Темна тема';
      v100 = await publish('1.0.0', appId, notes);
      const rollout = await startRollout(stable, v100, 10000);
      expect(rollout.status).toBe('completed');
      expect(await baselineOf(stable)).toBe('1.0.0');

      const offer = await check(fleet[0] as Client, '0.9.0');
      expect(offer).toMatchObject({
        status: 'update_available',
        releaseId: v100,
        rolloutId: null,
        version: '1.0.0',
        keyId,
        currentReleaseRevoked: false,
        // Exactly as the publisher wrote them.
        notes,
        publishedAt: expect.any(String),
        history: [{ version: '1.0.0', notes, publishedAt: expect.any(String) }],
        historyTruncated: false,
      });
      // The client verifies the manifest with its pinned key and the artifact digest.
      const signature = decodeSignature(offer.signature ?? '');
      expect(
        signature &&
          verifyManifestSignature(
            rawPublicKey,
            Buffer.from(offer.manifest ?? '', 'base64url'),
            signature,
          ),
      ).toBe(true);
      const downloaded = Buffer.from(await (await fetch(offer.downloadUrl ?? '')).arrayBuffer());
      expect(sha256(downloaded)).toBe(offer.artifact?.sha256);
      expect(downloaded.equals(installers.get('1.0.0') ?? Buffer.alloc(0))).toBe(true);
    });

    it('offers a candidate exactly to its deterministic cohort and expands monotonically', async () => {
      v110 = await publish('1.1.0');
      const rollout = await startRollout(stable, v110, 0);
      expect(rollout.status).toBe('running');
      for (const c of fleet) {
        expect((await check(c, '1.0.0')).status).toBe('no_eligible_update');
      }
      const salt = await saltOf(rollout.id);
      let previous = new Set<string>();
      for (const bps of [2500, 5000, 7500]) {
        await ci().post(`/v1/rollouts/${rollout.id}/advance`, { percentageBps: bps }).expect(200);
        const offered = new Set<string>();
        for (const c of fleet) {
          const result = await check(c, '1.0.0');
          if (result.status === 'update_available') {
            expect(result).toMatchObject({ releaseId: v110, rolloutId: rollout.id });
            offered.add(c.id);
          } else {
            expect(result.status).toBe('no_eligible_update');
          }
        }
        const expected = new Set(
          fleet.filter((c) => cohortBucket(rollout.id, salt, c.id) < bps).map((c) => c.id),
        );
        expect([...offered].sort()).toEqual([...expected].sort());
        for (const id of previous) {
          expect(offered.has(id)).toBe(true);
        }
        previous = offered;
      }

      // Installations still on 0.9.0 outside the cohort get the 1.0.0 baseline.
      const outside = fleet.find((c) => cohortBucket(rollout.id, salt, c.id) >= 7500);
      if (outside) {
        expect(await check(outside, '0.9.0')).toMatchObject({
          status: 'update_available',
          releaseId: v100,
          rolloutId: null,
        });
      }
    });

    it('enforces the manual rollout state machine', async () => {
      const active = (await ci().get(`/v1/channels/${stable}/distribution`).expect(200)).body as {
        activeRollout: { id: string; percentageBps: number };
      };
      const id = active.activeRollout.id;
      const lower = await ci()
        .post(`/v1/rollouts/${id}/advance`, { percentageBps: 100 })
        .expect(409);
      expect(lower.body).toMatchObject({ code: 'percentage_not_increasing' });
      await ci().post(`/v1/rollouts/${id}/advance`, { percentageBps: 10001 }).expect(400);
      await ci().post(`/v1/rollouts/${id}/resume`).expect(409);

      await ci().post(`/v1/rollouts/${id}/pause`).expect(200);
      // Paused: eligible installations stay eligible, nothing expands.
      const salt = await saltOf(id);
      const inCohort = fleet.find(
        (c) => cohortBucket(id, salt, c.id) < active.activeRollout.percentageBps,
      );
      const outOfCohort = fleet.find(
        (c) => cohortBucket(id, salt, c.id) >= active.activeRollout.percentageBps,
      );
      if (!inCohort || !outOfCohort) {
        throw new Error('fleet does not span the cohort boundary');
      }
      expect(await check(inCohort, '1.0.0')).toMatchObject({
        status: 'update_available',
        rolloutId: id,
      });
      expect((await check(outOfCohort, '1.0.0')).status).toBe('no_eligible_update');
      const paused = await ci()
        .post(`/v1/rollouts/${id}/advance`, { percentageBps: 9000 })
        .expect(409);
      expect(paused.body).toMatchObject({ code: 'rollout_not_running' });
      await ci().post(`/v1/rollouts/${id}/resume`).expect(200);

      const second = await ci()
        .post(`/v1/channels/${stable}/rollouts`, { releaseId: v110, percentageBps: 10 })
        .expect(409);
      expect(second.body).toMatchObject({ code: 'rollout_active' });
    });

    it('never offers a downgrade, including to installations already on the candidate', async () => {
      for (const c of fleet.slice(0, 5)) {
        expect((await check(c, '1.1.0')).status).toBe('up_to_date');
        expect((await check(c, '1.1.0+local.build')).status).toBe('up_to_date');
      }
    });

    it('completes at 100% and makes the candidate the new baseline for everyone', async () => {
      const active = (await ci().get(`/v1/channels/${stable}/distribution`).expect(200)).body as {
        activeRollout: { id: string };
      };
      const completed = await ci()
        .post(`/v1/rollouts/${active.activeRollout.id}/advance`, { percentageBps: 10000 })
        .expect(200);
      expect(completed.body).toMatchObject({ status: 'completed', percentageBps: 10000 });
      expect(await baselineOf(stable)).toBe('1.1.0');
      for (const c of fleet) {
        expect(await check(c, '1.0.0')).toMatchObject({
          status: 'update_available',
          releaseId: v110,
          rolloutId: null,
        });
      }
      const older = await ci()
        .post(`/v1/channels/${stable}/rollouts`, { releaseId: v100, percentageBps: 100 })
        .expect(409);
      expect(older.body).toMatchObject({ code: 'already_baseline' });
    });

    it('rejects rollouts that are not newer than the baseline', async () => {
      const v105 = await publish('1.0.5');
      const response = await ci()
        .post(`/v1/channels/${stable}/rollouts`, { releaseId: v105, percentageBps: 100 })
        .expect(409);
      expect(response.body).toMatchObject({ code: 'not_newer_than_baseline' });
    });

    it('falls back to the previous baseline on revocation and offers recovery', async () => {
      const v120 = await publish('1.2.0');
      await startRollout(stable, v120, 10000);
      expect(await baselineOf(stable)).toBe('1.2.0');
      const onV120 = fleet[1] as Client;

      await ci().post(`/v1/releases/${v120}/revoke`, { reason: 'data loss' }).expect(200);
      expect(await baselineOf(stable)).toBe('1.1.0');
      expect(await check(onV120, '1.2.0')).toEqual({ status: 'current_release_revoked' });
      expect(await check(fleet[2] as Client, '1.0.0')).toMatchObject({
        status: 'update_available',
        releaseId: v110,
      });

      const v121 = await publish('1.2.1');
      await startRollout(stable, v121, 10000);
      expect(await check(onV120, '1.2.0')).toMatchObject({
        status: 'update_available',
        releaseId: v121,
        currentReleaseRevoked: true,
        history: [{ version: '1.2.1', notes: '' }],
      });
      expect(await check(onV120, '0.9.0')).toMatchObject({
        history: [{ version: '1.2.1' }, { version: '1.1.0', notes: '' }, { version: '1.0.0' }],
      });
    });

    it('revoking a release stops its active rollout immediately', async () => {
      const v130 = await publish('1.3.0');
      const rollout = await startRollout(stable, v130, 10000 - 1);
      await ci().post(`/v1/releases/${v130}/revoke`, { reason: 'crash' }).expect(200);
      const after = (await ci().get(`/v1/rollouts/${rollout.id}`).expect(200)).body as {
        status: string;
      };
      expect(after.status).toBe('revoked');
      for (const c of fleet.slice(0, 5)) {
        const result = await check(c, '1.2.1');
        expect(result.status).toBe('up_to_date');
      }
    });

    it('withdraws a release from one channel without revoking it', async () => {
      const v140 = await publish('1.4.0');
      const rollout = await startRollout(stable, v140, 5000);
      await ci().post(`/v1/channels/${stable}/releases/${v140}/withdraw`).expect(204);
      expect(
        ((await ci().get(`/v1/rollouts/${rollout.id}`).expect(200)).body as { status: string })
          .status,
      ).toBe('cancelled');
      for (const c of fleet) {
        expect((await check(c, '1.2.1')).status).toBe('up_to_date');
      }
      const release = (await ci().get(`/v1/releases/${v140}`).expect(200)).body as {
        status: string;
      };
      expect(release.status).toBe('published');

      // Withdrawing the baseline falls back to the previous approved release.
      const v121 = (await ci().get(`/v1/channels/${stable}/distribution`).expect(200)).body as {
        baseline: { releaseId: string };
      };
      await ci()
        .post(`/v1/channels/${stable}/releases/${v121.baseline.releaseId}/withdraw`)
        .expect(204);
      expect(await baselineOf(stable)).toBe('1.1.0');
      const again = await ci()
        .post(`/v1/channels/${stable}/rollouts`, { releaseId: v140, percentageBps: 100 })
        .expect(409);
      expect(again.body).toMatchObject({ code: 'release_withdrawn' });
    });

    it('authorizes only the release a fresh check would offer', async () => {
      const c = await register('1.0.0', { channel: 'beta' });
      const v200 = await publish('2.0.0');
      await startRollout(beta, v200, 10000);
      const offer = await check(c, '1.0.0');
      expect(offer).toMatchObject({
        status: 'update_available',
        releaseId: v200,
        history: [{ version: '2.0.0' }],
      });

      const ok = await client(c)
        .post('/v1/client/updates/authorize', { releaseId: v200 })
        .expect(200);
      expect(ok.body).toMatchObject({ authorized: true, releaseId: v200 });
      const other = await client(c)
        .post('/v1/client/updates/authorize', { releaseId: v110 })
        .expect(200);
      expect(other.body).toEqual({ authorized: false, reason: 'superseded' });

      await ci().post(`/v1/releases/${v200}/revoke`, { reason: 'bad' }).expect(200);
      const revoked = await client(c)
        .post('/v1/client/updates/authorize', { releaseId: v200 })
        .expect(200);
      expect(revoked.body).toEqual({ authorized: false, reason: 'up_to_date' });
    });

    it('selects only compatible targets', async () => {
      const response = await request(harness.server)
        .post('/v1/client/installations')
        .send({
          applicationId: appId,
          platform: 'macos',
          arch: 'aarch64',
          packageType: 'dmg',
          currentVersion: '0.5.0',
        })
        .expect(201);
      const mac = {
        id: (response.body as Client & { installationId: string }).installationId,
        credential: (response.body as { credential: string }).credential,
      };
      expect(await check(mac, '0.5.0')).toEqual({ status: 'unsupported_target' });
    });
  });

  describe('concurrency, channel assignment and isolation', () => {
    it('lets exactly one of several concurrent rollout starts win', async () => {
      const race = (
        (
          await harness
            .as(alice)
            .post(`/v1/applications/${appId}/channels`, { slug: 'race', name: 'Race' })
            .expect(201)
        ).body as { id: string }
      ).id;
      const candidates = [];
      for (const version of ['3.0.0', '3.0.1', '3.0.2', '3.0.3', '3.0.4']) {
        candidates.push(await publish(version));
      }
      const responses = await Promise.all(
        candidates.map((releaseId) =>
          ci().post(`/v1/channels/${race}/rollouts`, { releaseId, percentageBps: 100 }),
        ),
      );
      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([201, 409, 409, 409, 409]);
      for (const response of responses.filter((r) => r.status === 409)) {
        expect(response.body).toMatchObject({ code: 'rollout_active' });
      }
      const rows = (await harness.dataSource.query(
        `SELECT count(*)::int AS n FROM rollouts WHERE channel_id = $1 AND status IN ('running', 'paused')`,
        [race],
      )) as { n: number }[];
      expect(rows[0]?.n).toBe(1);
    });

    it('moves an installation into a private channel only by admin assignment', async () => {
      const c = await register('0.1.0');
      const v900 = await publish('9.0.0');
      await startRollout(internal, v900, 10000);
      expect((await check(c, '0.1.0')).releaseId).not.toBe(v900);
      await harness
        .as(alice)
        .patch(`/v1/installations/${c.id}`, { channelId: internal })
        .expect(200);
      expect(await check(c, '0.1.0')).toMatchObject({
        status: 'update_available',
        releaseId: v900,
      });
      await ci().patch(`/v1/installations/${c.id}`, { channelId: stable }).expect(403);
    });

    it('deleting an installation revokes its credential', async () => {
      const c = await register('0.1.0');
      await harness.as(alice).delete(`/v1/installations/${c.id}`).expect(204);
      await client(c).post('/v1/client/updates/check', { currentVersion: '0.1.0' }).expect(401);
    });

    it("hides tenant A's rollouts and installations from tenant B", async () => {
      const c = await register('0.1.0');
      const rollouts = (await ci().get(`/v1/channels/${stable}/rollouts`).expect(200)).body as {
        items: { id: string }[];
      };
      const rolloutId = rollouts.items[0]?.id ?? '';
      const otherOrg = (
        (
          await harness
            .as(bob)
            .post('/v1/organizations', { slug: 'globex', name: 'Globex' })
            .expect(201)
        ).body as { id: string }
      ).id;
      const otherApp = (
        (
          await harness
            .as(bob)
            .post(`/v1/organizations/${otherOrg}/applications`, { slug: 'gx', name: 'G' })
            .expect(201)
        ).body as { id: string }
      ).id;
      const foreignKey = (
        (
          await harness
            .as(bob)
            .post(`/v1/applications/${otherApp}/api-keys`, {
              name: 'g',
              scopes: ['releases.read', 'releases.write', 'releases.publish'],
              expiresInDays: 1,
            })
            .expect(201)
        ).body as { secret: string }
      ).secret;

      for (const intruder of [harness.as(bob), harness.as(foreignKey)]) {
        const probes = [
          intruder.post(`/v1/channels/${stable}/rollouts`, {
            releaseId: v100Lookup(),
            percentageBps: 1,
          }),
          intruder.get(`/v1/channels/${stable}/rollouts`),
          intruder.get(`/v1/channels/${stable}/distribution`),
          intruder.post(`/v1/channels/${stable}/releases/${v100Lookup()}/withdraw`),
          intruder.get(`/v1/rollouts/${rolloutId}`),
          intruder.post(`/v1/rollouts/${rolloutId}/pause`),
          intruder.post(`/v1/rollouts/${rolloutId}/resume`),
          intruder.post(`/v1/rollouts/${rolloutId}/advance`, { percentageBps: 10000 }),
          intruder.post(`/v1/rollouts/${rolloutId}/cancel`, {}),
          intruder.patch(`/v1/rollouts/${rolloutId}/policy`, {
            stages: [{ targetBps: 10000, minimumDurationSeconds: 0 }],
            expectedPolicyVersion: 1,
            expectedStage: 0,
          }),
        ];
        for (const probe of probes) {
          const response = await probe;
          expect(response.status).toBe(404);
          expect(response.body).toMatchObject({ code: 'not_found' });
        }
      }
      for (const probe of [
        harness.as(bob).get(`/v1/applications/${appId}/installations`),
        harness.as(bob).patch(`/v1/installations/${c.id}`, { channelId: stable }),
        harness.as(bob).delete(`/v1/installations/${c.id}`),
        harness.as(bob).patch(`/v1/channels/${stable}`, { visibility: 'private' }),
      ]) {
        const response = await probe;
        expect(response.status).toBe(404);
      }
      // A tenant-B installation never sees tenant-A releases.
      const foreignClient = await register('0.0.1', {}, otherApp);
      expect(await check(foreignClient, '0.0.1')).toEqual({ status: 'up_to_date' });
    });

    let cachedV100: string | undefined;
    function v100Lookup(): string {
      return cachedV100 ?? '00000000-0000-4000-8000-000000000000';
    }
    beforeAll(async () => {
      const page = (await ci().get(`/v1/applications/${appId}/releases?limit=100`).expect(200))
        .body as {
        items: { id: string; version: string }[];
      };
      cachedV100 = page.items.find((release) => release.version === '1.0.0')?.id;
    });
  });

  it('audits rollout operations', async () => {
    const audit = (
      await harness.as(alice).get(`/v1/organizations/${orgId}/audit?limit=100`).expect(200)
    ).body as { items: { action: string }[] };
    const actions = new Set(audit.items.map((entry) => entry.action));
    for (const action of [
      'rollout.started',
      'rollout.advanced',
      'rollout.paused',
      'rollout.resumed',
      'rollout.completed',
      'release.withdrawn',
      'installation.channel_assigned',
      'installation.deleted',
      'channel.created',
    ]) {
      expect(actions).toContain(action);
    }
  });
});

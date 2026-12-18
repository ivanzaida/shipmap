import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
import { purgeExpiredTelemetry } from '@shipmap/database';
import { canonicalJson, decodePublicKey, signingKeyId } from '@shipmap/domain';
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
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const DAY_MS = 86_400_000;
const QUOTA = 40;

interface Client {
  id: string;
  credential: string;
}

interface TokenBody {
  id: string;
  applicationId: string;
  channelId: string;
  name: string;
  status: string;
  expiresAt: string | null;
  maxUses: number | null;
  useCount: number;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

interface Funnel {
  offered: number;
  started: number;
  succeeded: number;
  failed: number;
  startRateBps: number | null;
  installRateBps: number | null;
  filter: { releaseId: string | null; rolloutId: string | null };
  byRelease: {
    releaseId: string;
    version: string;
    offered: number;
    started: number;
    succeeded: number;
    failed: number;
  }[];
}

/**
 * ADR 0016: enrollment tokens for private channels, the per-application
 * registration quota and server-recorded offers with the offer → install
 * funnel.
 */
describeIntegration('Enrollment, registration quota and offers (HTTP + PostgreSQL + S3)', () => {
  let harness: Harness;
  let alice: Session;
  let admin: Session;
  let publisher: Session;
  let bob: Session;
  let orgId: string;
  let appId: string;
  let stable: string;
  let beta: string;
  let internal: string;
  let otherInternal: string;
  let otherAppId: string;
  let bobAppId: string;
  let bobInternal: string;
  let ciKey: string;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyB64 = publicKey.export({ format: 'jwk' }).x ?? '';
  const rawKey = decodePublicKey(publicKeyB64);
  if (!rawKey) {
    throw new Error('test key does not decode');
  }
  const keyId = signingKeyId(rawKey);

  const ci = () => harness.as(ciKey);
  const client = (c: Client) => harness.as(c.credential);

  const registration = (extra: Record<string, unknown> = {}, application = appId) =>
    request(harness.server)
      .post('/v1/client/installations')
      .send({
        applicationId: application,
        platform: 'windows',
        arch: 'x86_64',
        packageType: 'msi',
        currentVersion: '1.0.0',
        ...extra,
      });

  async function register(
    extra: Record<string, unknown> = {},
    application = appId,
  ): Promise<Client & { channel: { id: string; slug: string } }> {
    const body = (await registration(extra, application).expect(201)).body as {
      installationId: string;
      credential: string;
      channel: { id: string; slug: string };
    };
    return { id: body.installationId, credential: body.credential, channel: body.channel };
  }

  async function createToken(
    session: Session,
    channel: string,
    body: Record<string, unknown> = { name: 'Pilot testers' },
  ): Promise<{ enrollmentToken: TokenBody; token: string }> {
    return (
      await harness.as(session).post(`/v1/channels/${channel}/enrollment-tokens`, body).expect(201)
    ).body as { enrollmentToken: TokenBody; token: string };
  }

  async function tokenRow(id: string, session: Session = alice): Promise<TokenBody> {
    const page = (
      await harness
        .as(session)
        .get(`/v1/applications/${appId}/enrollment-tokens?limit=100`)
        .expect(200)
    ).body as { items: TokenBody[] };
    const found = page.items.find((item) => item.id === id);
    if (!found) {
      throw new Error(`token ${id} not listed`);
    }
    return found;
  }

  async function denied(extra: Record<string, unknown>, application = appId): Promise<void> {
    const response = await registration(extra, application).expect(403);
    expect(response.body).toMatchObject({ code: 'invalid_enrollment_token' });
  }

  async function publish(version: string): Promise<string> {
    const releaseId = (
      (await ci().post(`/v1/applications/${appId}/releases`, { version }).expect(201)).body as {
        id: string;
      }
    ).id;
    const bytes = Buffer.from(`installer ${version}`);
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
        applicationId: appId,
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

  async function createApp(session: Session, org: string, slug: string): Promise<string> {
    return (
      (
        await harness
          .as(session)
          .post(`/v1/organizations/${org}/applications`, { slug, name: slug })
          .expect(201)
      ).body as { id: string }
    ).id;
  }

  async function createChannel(
    application: string,
    slug: string,
    visibility: 'public' | 'private',
    session: Session = alice,
  ): Promise<string> {
    return (
      (
        await harness
          .as(session)
          .post(`/v1/applications/${application}/channels`, { slug, name: slug, visibility })
          .expect(201)
      ).body as { id: string }
    ).id;
  }

  async function member(email: string, role: string): Promise<Session> {
    await harness.createUser(email);
    await harness.as(alice).post(`/v1/organizations/${orgId}/members`, { email, role }).expect(201);
    return harness.login(email);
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
    harness = await startHarness(testConfig({ REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY: QUOTA }));
    await harness.createUser('owner@example.test');
    await harness.createUser('bob@example.test');
    alice = await harness.login('owner@example.test');
    bob = await harness.login('bob@example.test');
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
    ).body as { id: string; defaultChannelId: string };
    appId = app.id;
    stable = app.defaultChannelId;
    beta = await createChannel(appId, 'beta', 'public');
    internal = await createChannel(appId, 'internal', 'private');
    otherInternal = await createChannel(appId, 'other-internal', 'private');
    otherAppId = await createApp(alice, orgId, 'tool');
    const bobOrg = (
      (await harness.as(bob).post('/v1/organizations', { slug: 'bobco', name: 'Bob' }).expect(201))
        .body as { id: string }
    ).id;
    bobAppId = await createApp(bob, bobOrg, 'rival');
    bobInternal = await createChannel(bobAppId, 'internal', 'private', bob);
    admin = await member('admin@example.test', 'admin');
    publisher = await member('publisher@example.test', 'publisher');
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

  describe('enrollment tokens', () => {
    it('are created by owners and admins for private channels, shown once and hashed', async () => {
      const created = await createToken(admin, internal, {
        name: 'QA lab',
        expiresInDays: 30,
        maxUses: 5,
      });
      expect(created.token).toMatch(/^sme_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/);
      expect(created.enrollmentToken).toMatchObject({
        applicationId: appId,
        channelId: internal,
        name: 'QA lab',
        status: 'active',
        maxUses: 5,
        useCount: 0,
        revokedAt: null,
      });
      expect(created.enrollmentToken.expiresAt).not.toBeNull();
      const stored = (await harness.dataSource.query(
        `SELECT secret_hash FROM enrollment_tokens WHERE id = $1`,
        [created.enrollmentToken.id],
      )) as { secret_hash: string }[];
      const secret = created.token.split('_').slice(2).join('_');
      expect(stored[0]?.secret_hash).toBe(sha256(Buffer.from(secret)));
      const listed = await harness
        .as(alice)
        .get(`/v1/applications/${appId}/enrollment-tokens?channelId=${internal}`)
        .expect(200);
      expect(JSON.stringify(listed.body)).not.toContain(secret);
      expect((listed.body as { items: TokenBody[] }).items.map((t) => t.id)).toContain(
        created.enrollmentToken.id,
      );

      const forever = await createToken(alice, internal, { name: 'Forever' });
      expect(forever.enrollmentToken).toMatchObject({ expiresAt: null, maxUses: null });
    });

    it('refuses public channels, other roles, API keys and bad input', async () => {
      for (const channel of [stable, beta]) {
        const response = await harness
          .as(alice)
          .post(`/v1/channels/${channel}/enrollment-tokens`, { name: 'x' })
          .expect(422);
        expect(response.body).toMatchObject({ code: 'channel_not_private' });
      }
      await harness
        .as(publisher)
        .post(`/v1/channels/${internal}/enrollment-tokens`, { name: 'x' })
        .expect(403);
      await harness.as(publisher).get(`/v1/applications/${appId}/enrollment-tokens`).expect(403);
      const byKey = await ci()
        .post(`/v1/channels/${internal}/enrollment-tokens`, { name: 'x' })
        .expect(403);
      expect(byKey.body).toMatchObject({ code: 'user_credentials_required' });
      for (const body of [
        {},
        { name: 'x', maxUses: 0 },
        { name: 'x', expiresInDays: 0 },
        { name: 'x', expiresInDays: 366 },
        { name: 'x', channelId: otherInternal },
      ]) {
        await harness
          .as(alice)
          .post(`/v1/channels/${internal}/enrollment-tokens`, body)
          .expect(400);
      }
    });

    it('registers straight into the private channel and counts each use', async () => {
      const { enrollmentToken, token } = await createToken(alice, internal);
      const first = await register({ enrollmentToken: token });
      expect(first.channel).toEqual({ id: internal, slug: 'internal' });
      // Naming the token's own channel is fine; naming another one is not.
      const second = await register({ enrollmentToken: token, channel: 'internal' });
      expect(second.channel.id).toBe(internal);
      for (const channel of ['beta', 'other-internal', 'stable']) {
        const response = await registration({ enrollmentToken: token, channel }).expect(422);
        expect(response.body).toMatchObject({ code: 'channel_not_selectable' });
      }
      const row = await tokenRow(enrollmentToken.id);
      expect(row).toMatchObject({ useCount: 2, status: 'active' });
      expect(row.lastUsedAt).not.toBeNull();

      const enrolled = (
        await harness
          .as(alice)
          .get(`/v1/applications/${appId}/installations?enrollmentTokenId=${enrollmentToken.id}`)
          .expect(200)
      ).body as { items: { id: string; channelId: string; enrollmentTokenId: string }[] };
      expect(enrolled.items.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
      expect(enrolled.items.every((item) => item.channelId === internal)).toBe(true);
      expect(enrolled.items.every((item) => item.enrollmentTokenId === enrollmentToken.id)).toBe(
        true,
      );
      // Installations registered without a token carry none.
      const plain = await register();
      const listed = (
        await harness
          .as(alice)
          .get(`/v1/applications/${appId}/installations?id=${plain.id}`)
          .expect(200)
      ).body as { items: { enrollmentTokenId: string | null; channelId: string }[] };
      expect(listed.items[0]).toMatchObject({ enrollmentTokenId: null, channelId: stable });
    });

    it('refuses malformed, unknown, foreign, revoked, expired and used-up tokens alike', async () => {
      const { enrollmentToken, token } = await createToken(alice, internal, {
        name: 'Limited',
        maxUses: 2,
      });
      await denied({ enrollmentToken: 'not-a-token' });
      await denied({ enrollmentToken: token.replace(/^sme_/, 'smi_') });
      const id = token.slice(4, 36);
      const secret = token.slice(37);
      await denied({
        enrollmentToken: `sme_${id}_${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`,
      });
      await denied({ enrollmentToken: `sme_${randomUUID().replace(/-/g, '')}_${secret}` });
      // Wrong application: same tenant and another tenant.
      await denied({ enrollmentToken: token }, otherAppId);
      await denied({ enrollmentToken: token }, bobAppId);
      // None of the refusals spent a use.
      expect((await tokenRow(enrollmentToken.id)).useCount).toBe(0);

      await register({ enrollmentToken: token });
      await register({ enrollmentToken: token });
      await denied({ enrollmentToken: token });
      expect(await tokenRow(enrollmentToken.id)).toMatchObject({
        useCount: 2,
        status: 'used_up',
      });

      const expiring = await createToken(alice, internal, { name: 'Day', expiresInDays: 1 });
      await register({ enrollmentToken: expiring.token });
      harness.clock.advance(DAY_MS + 1000);
      await denied({ enrollmentToken: expiring.token });
      // A day later the old access token has expired too.
      const later = await harness.login('owner@example.test');
      expect((await tokenRow(expiring.enrollmentToken.id, later)).status).toBe('expired');
      harness.clock.reset();

      const revoked = await createToken(alice, internal, { name: 'Revoked' });
      await harness
        .as(admin)
        .post(`/v1/enrollment-tokens/${revoked.enrollmentToken.id}/revoke`)
        .expect(200);
      await denied({ enrollmentToken: revoked.token });
    });

    it('never lets concurrent registrations pass the use limit', async () => {
      const { enrollmentToken, token } = await createToken(alice, internal, {
        name: 'Race',
        maxUses: 3,
      });
      const responses = await Promise.all(
        Array.from({ length: 8 }, () => registration({ enrollmentToken: token })),
      );
      expect(responses.filter((r) => r.status === 201)).toHaveLength(3);
      expect(responses.filter((r) => r.status === 403)).toHaveLength(5);
      expect((await tokenRow(enrollmentToken.id)).useCount).toBe(3);
    });

    it('grants nothing beyond a new installation in its channel', async () => {
      const { token } = await createToken(alice, internal);
      // Not a bearer credential anywhere.
      for (const path of [
        `/v1/applications/${appId}`,
        `/v1/applications/${appId}/installations`,
        `/v1/applications/${appId}/enrollment-tokens`,
      ]) {
        await harness.as(token).get(path).expect(401);
      }
      await harness
        .as(token)
        .post('/v1/client/updates/check', { currentVersion: '1.0.0' })
        .expect(401);
      // It does not override the application's registration switch.
      await harness
        .as(alice)
        .patch(`/v1/applications/${otherAppId}`, { registrationEnabled: false })
        .expect(200);
      const toolInternal = await createChannel(otherAppId, 'internal', 'private');
      const toolToken = await createToken(alice, toolInternal);
      const closed = await registration({ enrollmentToken: toolToken.token }, otherAppId).expect(
        403,
      );
      expect(closed.body).toMatchObject({ code: 'registration_disabled' });
      const unused = (
        await harness.as(alice).get(`/v1/applications/${otherAppId}/enrollment-tokens`).expect(200)
      ).body as { items: TokenBody[] };
      expect(unused.items[0]?.useCount).toBe(0);
      // The installation it creates is an ordinary client.
      const c = await register({ enrollmentToken: token });
      const onAdmin = await client(c).get(`/v1/applications/${appId}`).expect(403);
      expect(onAdmin.body).toMatchObject({ code: 'user_credentials_required' });
      await client(c).post(`/v1/channels/${internal}/enrollment-tokens`, { name: 'x' }).expect(403);
      await client(c).patch(`/v1/installations/${c.id}`, { channelId: otherInternal }).expect(403);
    });

    it('revokes idempotently, audits without secrets and keeps enrolled installations', async () => {
      const { enrollmentToken, token } = await createToken(alice, internal, { name: 'Audited' });
      const c = await register({ enrollmentToken: token });
      const first = await harness
        .as(alice)
        .post(`/v1/enrollment-tokens/${enrollmentToken.id}/revoke`)
        .expect(200);
      const second = await harness
        .as(alice)
        .post(`/v1/enrollment-tokens/${enrollmentToken.id}/revoke`)
        .expect(200);
      expect(first.body).toMatchObject({ status: 'revoked', useCount: 1 });
      expect((second.body as TokenBody).revokedAt).toBe((first.body as TokenBody).revokedAt);
      await harness
        .as(publisher)
        .post(`/v1/enrollment-tokens/${enrollmentToken.id}/revoke`)
        .expect(403);
      const listed = (
        await harness.as(alice).get(`/v1/applications/${appId}/installations?id=${c.id}`)
      ).body as { items: { channelId: string }[] };
      expect(listed.items[0]?.channelId).toBe(internal);

      const audit = (
        await harness.as(alice).get(`/v1/organizations/${orgId}/audit?limit=100`).expect(200)
      ).body as {
        items: { action: string; resourceId: string | null; details: Record<string, unknown> }[];
      };
      const entries = audit.items.filter((entry) => entry.resourceId === enrollmentToken.id);
      expect(entries.map((entry) => entry.action).sort()).toEqual([
        'enrollment_token.created',
        'enrollment_token.revoked',
      ]);
      const secret = token.split('_').slice(2).join('_');
      expect(JSON.stringify(entries)).not.toContain(secret);
      expect(entries.find((e) => e.action === 'enrollment_token.created')?.details).toMatchObject({
        channelId: internal,
        name: 'Audited',
      });
    });

    it("hides one tenant's tokens from another", async () => {
      const mine = await createToken(alice, internal, { name: 'Mine' });
      const theirs = (
        await harness
          .as(bob)
          .post(`/v1/channels/${bobInternal}/enrollment-tokens`, { name: 'Theirs' })
          .expect(201)
      ).body as { enrollmentToken: TokenBody; token: string };
      const probes: [Session, string, string, object?][] = [
        [bob, 'GET', `/v1/applications/${appId}/enrollment-tokens`],
        [bob, 'POST', `/v1/channels/${internal}/enrollment-tokens`, { name: 'x' }],
        [bob, 'POST', `/v1/enrollment-tokens/${mine.enrollmentToken.id}/revoke`],
        [bob, 'GET', `/v1/applications/${appId}/metrics/funnel`],
        [alice, 'GET', `/v1/applications/${bobAppId}/enrollment-tokens`],
        [alice, 'POST', `/v1/channels/${bobInternal}/enrollment-tokens`, { name: 'x' }],
        [alice, 'POST', `/v1/enrollment-tokens/${theirs.enrollmentToken.id}/revoke`],
        [alice, 'GET', `/v1/applications/${bobAppId}/metrics/funnel`],
        [alice, 'POST', `/v1/enrollment-tokens/${randomUUID()}/revoke`],
      ];
      for (const [session, method, path, body] of probes) {
        const as = harness.as(session);
        const response = method === 'GET' ? await as.get(path) : await as.post(path, body);
        expect([method, path, response.status]).toEqual([method, path, 404]);
      }
      // Tenant B's token works only for tenant B's application.
      await denied({ enrollmentToken: theirs.token });
      expect((await tokenRow(mine.enrollmentToken.id)).status).toBe('active');
    });
  });

  describe('per-application registration quota', () => {
    it('caps valid registrations per application and tells clients when to retry', async () => {
      const flood = await createApp(alice, orgId, 'flood');
      const floodInternal = await createChannel(flood, 'internal', 'private');
      const { enrollmentToken, token } = await createToken(alice, floodInternal);
      // Refused registrations do not spend the quota.
      for (let i = 0; i < 5; i += 1) {
        await registration({ channel: 'nope' }, flood).expect(422);
        await registration({ enrollmentToken: 'sme_bad' }, flood).expect(403);
      }
      for (let i = 0; i < QUOTA; i += 1) {
        await register({}, flood);
      }
      const response = await registration({}, flood).expect(429);
      expect(response.body).toMatchObject({ code: 'registration_quota_exceeded' });
      const retryAfter = Number(response.headers['retry-after']);
      expect(retryAfter).toBeGreaterThan(86_000);
      expect(retryAfter).toBeLessThanOrEqual(86_400);
      // Enrollment tokens count too, and a refused one keeps its use.
      await registration({ enrollmentToken: token }, flood).expect(429);
      const listed = (
        await harness.as(alice).get(`/v1/applications/${flood}/enrollment-tokens`).expect(200)
      ).body as { items: TokenBody[] };
      expect(listed.items.find((t) => t.id === enrollmentToken.id)?.useCount).toBe(0);
      // Other applications are unaffected.
      await register();
    });
  });

  describe('server-recorded offers and the funnel', () => {
    let releaseId: string;
    let rolloutId: string;
    const offered: Client[] = [];

    const offerRows = async (installationId: string) =>
      (await harness.dataSource.query(
        `SELECT rollout_id, first_offered_at, last_offered_at FROM update_offers
          WHERE installation_id = $1`,
        [installationId],
      )) as { rollout_id: string | null; first_offered_at: Date; last_offered_at: Date }[];

    const report = (c: Client, attemptId: string, state: string, errorCode?: string) =>
      client(c)
        .post('/v1/client/update-attempts', {
          reports: [
            {
              attemptId,
              state,
              occurredAt: new Date().toISOString(),
              appVersion: '1.0.0',
              releaseId,
              rolloutId,
              ...(errorCode ? { errorCode } : {}),
            },
          ],
        })
        .expect(200);

    const funnel = async (query = '', session: Session = alice): Promise<Funnel> =>
      (
        await harness
          .as(session)
          .get(`/v1/applications/${appId}/metrics/funnel${query}`)
          .expect(200)
      ).body as Funnel;

    beforeAll(async () => {
      releaseId = await publish('2.0.0');
      rolloutId = (
        (
          await ci()
            // Below 100 %, so the rollout stays active and offers carry it.
            .post(`/v1/channels/${internal}/rollouts`, { releaseId, percentageBps: 9999 })
            .expect(201)
        ).body as { id: string }
      ).id;
    });

    it('records one row per installation and release, throttled, from checks only', async () => {
      const { token } = await createToken(alice, internal, { name: 'Funnel' });
      // At 99.99 % an installation is almost always in the cohort; one that
      // is not gets no offer (no baseline) and is simply replaced.
      while (offered.length < 3) {
        const c = await register({ enrollmentToken: token });
        const body = (
          await client(c).post('/v1/client/updates/check', { currentVersion: '1.0.0' }).expect(200)
        ).body as { status: string; releaseId?: string; rolloutId?: string };
        if (body.status === 'update_available') {
          expect(body).toMatchObject({ releaseId, rolloutId });
          offered.push(c);
        } else {
          expect(await offerRows(c.id)).toHaveLength(0);
        }
      }
      const [first] = offered;
      if (!first) throw new Error('no installation');
      const before = await offerRows(first.id);
      expect(before).toHaveLength(1);
      expect(before[0]?.rollout_id).toBe(rolloutId);

      // A repeat check inside the throttle window writes nothing.
      await client(first).post('/v1/client/updates/check', { currentVersion: '1.0.0' }).expect(200);
      expect(await offerRows(first.id)).toEqual(before);
      // After it, only last_offered_at moves.
      harness.clock.advance(301_000);
      await client(first).post('/v1/client/updates/check', { currentVersion: '1.0.0' }).expect(200);
      const after = await offerRows(first.id);
      expect(after).toHaveLength(1);
      expect(after[0]?.first_offered_at).toEqual(before[0]?.first_offered_at);
      expect(after[0]?.last_offered_at.getTime()).toBeGreaterThan(
        before[0]?.last_offered_at.getTime() ?? Infinity,
      );

      // Authorization rechecks are not offers.
      const authorizeOnly = await register({ enrollmentToken: token });
      await client(authorizeOnly).post('/v1/client/updates/authorize', { releaseId }).expect(200);
      expect(await offerRows(authorizeOnly.id)).toHaveLength(0);
      // Installations with nothing to offer record nothing.
      const upToDate = await register();
      await client(upToDate)
        .post('/v1/client/updates/check', { currentVersion: '1.0.0' })
        .expect(200);
      expect(await offerRows(upToDate.id)).toHaveLength(0);
    });

    it('counts offered installations through start and outcome, from the projection', async () => {
      const [installed, failed, idle] = offered;
      if (!installed || !failed || !idle) throw new Error('setup');
      const success = randomUUID();
      await report(installed, success, 'update.download.started');
      await report(installed, success, 'update.install.started');
      await report(installed, success, 'update.install.succeeded');
      // A duplicate report changes nothing.
      await report(installed, success, 'update.install.succeeded');
      const failure = randomUUID();
      await report(failed, failure, 'update.download.started');
      await report(failed, failure, 'update.verification.failed', 'digest_mismatch');
      // An installation that never got an offer is outside the funnel even
      // if it reports an attempt for the release.
      const stray = await register({ enrollmentToken: (await createToken(alice, internal)).token });
      await report(stray, randomUUID(), 'update.download.started');
      expect(idle.id).toBeTruthy();

      const all = await funnel();
      expect(all).toMatchObject({
        offered: 3,
        started: 2,
        succeeded: 1,
        failed: 1,
        startRateBps: 6667,
        installRateBps: 3333,
        filter: { releaseId: null, rolloutId: null },
      });
      expect(all.byRelease).toEqual([
        { releaseId, version: '2.0.0', offered: 3, started: 2, succeeded: 1, failed: 1 },
      ]);
      expect(await funnel(`?rolloutId=${rolloutId}`)).toMatchObject({ offered: 3, succeeded: 1 });
      expect(await funnel(`?releaseId=${randomUUID()}`)).toMatchObject({
        offered: 0,
        started: 0,
        startRateBps: null,
        installRateBps: null,
        byRelease: [],
      });

      // A retry that succeeds turns the failed installation into a success.
      const retry = randomUUID();
      await report(failed, retry, 'update.install.succeeded');
      expect(await funnel()).toMatchObject({ offered: 3, started: 2, succeeded: 2, failed: 0 });

      // Outside the window there is nothing.
      harness.clock.advance(2 * DAY_MS);
      const later = await harness.login('owner@example.test');
      expect(await funnel('?windowDays=1', later)).toMatchObject({ offered: 0 });
      expect(await funnel('?windowDays=3', later)).toMatchObject({ offered: 3 });
      harness.clock.reset();
      await harness.as(publisher).get(`/v1/applications/${appId}/metrics/funnel`).expect(200);
      await ci().get(`/v1/applications/${appId}/metrics/funnel`).expect(403);
    });

    it('expires offer records with attempt retention', async () => {
      const result = await purgeExpiredTelemetry(
        harness.dataSource,
        { rawReportDays: 90, attemptDays: 365 },
        new Date(Date.now() + 366 * DAY_MS),
      );
      expect(result.offersDeleted).toBeGreaterThanOrEqual(3);
      const left = (await harness.dataSource.query(
        `SELECT count(*)::int AS n FROM update_offers`,
      )) as { n: number }[];
      expect(left[0]?.n).toBe(0);
    });
  });
});

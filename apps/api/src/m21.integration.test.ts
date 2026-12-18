import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
import { fanOutAlerts, recordExpiringHeads } from '@shipmap/database';
import {
  canonicalHeadBytes,
  canonicalJson,
  decodePublicKey,
  formatHeadTimestamp,
  signingKeyId,
  type HeadRelease,
  type HeadV1,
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

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const DAY = 86_400;

interface Key {
  privateKey: KeyObject;
  publicKey: string;
  keyId: string;
}

function newKey(): Key {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const encoded = publicKey.export({ format: 'jwk' }).x ?? '';
  const raw = decodePublicKey(encoded);
  if (!raw) {
    throw new Error('test key does not decode');
  }
  return { privateKey, publicKey: encoded, keyId: signingKeyId(raw) };
}

interface Envelope {
  document: string;
  signatures: { keyId: string; signature: string }[];
}

function envelope(bytes: Buffer, ...keys: Key[]): Envelope {
  return {
    document: bytes.toString('base64url'),
    signatures: keys.map((key) => ({
      keyId: key.keyId,
      signature: sign(null, bytes, key.privateKey).toString('base64url'),
    })),
  };
}

interface Client {
  id: string;
  credential: string;
}

interface CheckBody {
  status: string;
  releaseId?: string;
  version?: string;
  manifest?: string;
  head?: Envelope;
}

interface PublishedRelease {
  id: string;
  version: string;
  digest: string;
}

/**
 * ADR 0021: signed, expiring channel heads against real PostgreSQL and S3:
 * key purposes, the head routes and every server-side check, heads in update
 * checks, enforce-mode narrowing, refresh and expiry events, permissions and
 * tenant isolation.
 */
describeIntegration('M21 signed channel heads (HTTP + PostgreSQL + S3)', () => {
  let harness: Harness;
  let alice: Session;
  let bob: Session;
  let viewer: Session;
  let orgId: string;
  let appId: string;
  let stableId: string;
  let betaId: string;
  let ciKey: string;
  let readOnlyKey: string;
  const releaseKey = newKey();
  const freshness = newKey();
  const freshnessNext = newKey();
  const unregistered = newKey();
  const releases = new Map<string, PublishedRelease>();

  const ci = () => harness.as(ciKey);
  const headPath = (slug: string, suffix = 'head', app = appId) =>
    `/v1/applications/${app}/channels/${slug}/${suffix}`;
  const nowSeconds = () => Math.floor(harness.clock.now().getTime() / 1000);

  function headDocument(overrides: Partial<HeadV1> = {}): HeadV1 {
    const issued = nowSeconds();
    return {
      schema: 'shipmap.head.v1',
      applicationId: appId,
      channel: 'stable',
      sequence: 1,
      issuedAt: formatHeadTimestamp(issued),
      expiresAt: formatHeadTimestamp(issued + 14 * DAY),
      releases: [],
      ...overrides,
    };
  }

  const listed = (...versions: string[]): HeadRelease[] =>
    versions.map((version) => {
      const release = releases.get(version);
      if (!release) throw new Error(`no release ${version}`);
      return { releaseId: release.id, version, manifestSha256: release.digest };
    });

  async function register(version: string, channel?: string): Promise<Client> {
    const response = await request(harness.server)
      .post('/v1/client/installations')
      .send({
        applicationId: appId,
        platform: 'windows',
        arch: 'x86_64',
        packageType: 'msi',
        currentVersion: version,
        ...(channel ? { channel } : {}),
      })
      .expect(201);
    const body = response.body as { installationId: string; credential: string };
    return { id: body.installationId, credential: body.credential };
  }

  async function check(c: Client, currentVersion: string): Promise<CheckBody> {
    return (
      await harness
        .as(c.credential)
        .post('/v1/client/updates/check', { currentVersion })
        .expect(200)
    ).body as CheckBody;
  }

  async function publish(version: string, key: Key = releaseKey): Promise<request.Response> {
    const releaseId = (
      (await ci().post(`/v1/applications/${appId}/releases`, { version }).expect(201)).body as {
        id: string;
      }
    ).id;
    const bytes = Buffer.from(`installer ${version} `.repeat(40), 'utf8');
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
        issuedAt: formatHeadTimestamp(nowSeconds()),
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
    const response = await ci().post(`/v1/releases/${releaseId}/publish`, {
      manifest: manifest.toString('base64url'),
      signature: sign(null, manifest, key.privateKey).toString('base64url'),
      keyId: key.keyId,
    });
    if (response.status === 200) {
      releases.set(version, { id: releaseId, version, digest: sha256(manifest) });
    }
    return response;
  }

  async function ship(version: string, channel: string): Promise<PublishedRelease> {
    await expectStatus(publish(version), 200);
    const release = releases.get(version);
    if (!release) throw new Error('not published');
    await ci()
      .post(`/v1/channels/${channel}/rollouts`, { releaseId: release.id, percentageBps: 10000 })
      .expect(201);
    return release;
  }

  function putHead(body: Envelope, slug = 'stable'): request.Test {
    return ci().put(headPath(slug), body);
  }

  /** Awaits a response and checks its status. */
  async function expectStatus(
    pending: Promise<request.Response> | request.Test,
    status: number,
  ): Promise<request.Response> {
    const response = await pending;
    expect({ status: response.status, body: response.body as unknown }).toMatchObject({ status });
    return response;
  }

  async function storedSequence(slug = 'stable'): Promise<number> {
    const status = (await ci().get(headPath(slug)).expect(200)).body as {
      head: { sequence: number } | null;
    };
    return status.head?.sequence ?? 0;
  }

  async function nextHead(overrides: Partial<HeadV1> = {}, ...keys: Key[]) {
    const document = headDocument({ sequence: (await storedSequence()) + 1, ...overrides });
    return putHead(
      envelope(canonicalHeadBytes(document), ...(keys.length > 0 ? keys : [freshness])),
    );
  }

  async function outboxEvents(type: string): Promise<Record<string, unknown>[]> {
    const rows = (await harness.dataSource.query(
      `SELECT payload FROM outbox WHERE event_type = $1 ORDER BY created_at`,
      [type],
    )) as { payload: { data: Record<string, unknown> } }[];
    return rows.map((row) => row.payload.data);
  }

  async function setMode(mode: 'off' | 'monitor' | 'enforce'): Promise<void> {
    await harness.as(alice).patch(`/v1/applications/${appId}`, { freshnessMode: mode }).expect(200);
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
    harness = await startHarness();
    await harness.createUser('owner@example.test');
    await harness.createUser('other@example.test');
    await harness.createUser('viewer@example.test');
    alice = await harness.login('owner@example.test');
    bob = await harness.login('other@example.test');
    viewer = await harness.login('viewer@example.test');
    orgId = (
      (
        await harness
          .as(alice)
          .post('/v1/organizations', { slug: 'acme', name: 'Acme' })
          .expect(201)
      ).body as { id: string }
    ).id;
    await harness
      .as(alice)
      .post(`/v1/organizations/${orgId}/members`, {
        email: 'viewer@example.test',
        role: 'viewer',
      })
      .expect(201);
    const app = (
      await harness
        .as(alice)
        .post(`/v1/organizations/${orgId}/applications`, { slug: 'desk', name: 'Desk' })
        .expect(201)
    ).body as { id: string; defaultChannelId: string };
    appId = app.id;
    stableId = app.defaultChannelId;
    betaId = (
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
    for (const [name, key, purpose] of [
      ['release', releaseKey, undefined],
      ['freshness', freshness, 'freshness'],
      ['freshness next', freshnessNext, 'freshness'],
    ] as const) {
      await harness
        .as(alice)
        .post(`/v1/applications/${appId}/signing-keys`, {
          name,
          publicKey: key.publicKey,
          ...(purpose ? { purpose } : {}),
        })
        .expect(201);
    }
    const apiKey = async (scopes: string[]) =>
      (
        (
          await harness
            .as(alice)
            .post(`/v1/applications/${appId}/api-keys`, { name: 'ci', scopes, expiresInDays: 30 })
            .expect(201)
        ).body as { secret: string }
      ).secret;
    ciKey = await apiKey(['releases.read', 'releases.write', 'releases.publish']);
    readOnlyKey = await apiKey(['releases.read']);
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  afterEach(() => {
    harness.clock.reset();
  });

  it('registers keys with a fixed purpose and keeps release and freshness keys apart', async () => {
    const keys = (
      (await harness.as(alice).get(`/v1/applications/${appId}/signing-keys`).expect(200)).body as {
        items: { keyId: string; purpose: string }[];
      }
    ).items;
    expect(Object.fromEntries(keys.map((key) => [key.keyId, key.purpose]))).toEqual({
      [releaseKey.keyId]: 'release',
      [freshness.keyId]: 'freshness',
      [freshnessNext.keyId]: 'freshness',
    });
    const refused = await expectStatus(publish('0.9.0', freshness), 422);
    expect(refused.body).toMatchObject({ code: 'wrong_key_purpose' });
    await harness
      .as(alice)
      .post(`/v1/applications/${appId}/signing-keys`, {
        name: 'bad',
        publicKey: unregistered.publicKey,
        purpose: 'timestamp',
      })
      .expect(400);
  });

  it('drafts the permitted set and stores a verified head with its exact bytes', async () => {
    await ship('1.0.0', stableId);
    await expectStatus(publish('1.1.0'), 200); // published, not promoted: not permitted

    const draft = (await ci().get(headPath('stable', 'head-draft')).expect(200)).body as {
      sequence: number;
      releases: HeadRelease[];
      previous: unknown;
      channel: string;
    };
    expect(draft).toMatchObject({ sequence: 1, previous: null, channel: 'stable' });
    expect(draft.releases).toEqual(listed('1.0.0'));
    const status = (await ci().get(headPath('stable')).expect(200)).body as {
      head: unknown;
      inSync: boolean;
      freshnessMode: string;
    };
    expect(status).toMatchObject({ head: null, inSync: false, freshnessMode: 'off' });

    const bytes = canonicalHeadBytes(headDocument({ releases: listed('1.0.0') }));
    const stored = (await expectStatus(putHead(envelope(bytes, freshness)), 200)).body as {
      sequence: number;
      documentSha256: string;
      keyIds: string[];
      freshness: string;
      envelope: Envelope;
    };
    expect(stored).toMatchObject({
      sequence: 1,
      documentSha256: sha256(bytes),
      keyIds: [freshness.keyId],
      freshness: 'fresh',
    });
    expect(Buffer.from(stored.envelope.document, 'base64url').equals(bytes)).toBe(true);

    const after = (await harness.as(viewer).get(headPath('stable')).expect(200)).body as {
      inSync: boolean;
      head: { sequence: number };
    };
    expect(after).toMatchObject({ inSync: true, head: { sequence: 1 } });
    const audit = (
      (await harness.as(alice).get(`/v1/organizations/${orgId}/audit`).expect(200)).body as {
        items: { action: string; details: Record<string, unknown> }[];
      }
    ).items.find((entry) => entry.action === 'channel_head.published');
    expect(audit?.details).toMatchObject({ channel: 'stable', sequence: 1, releaseCount: 1 });
  });

  it('refuses every head the server must not store', async () => {
    const base = await storedSequence();
    const next = base + 1;
    const doc = (overrides: Partial<HeadV1> = {}) =>
      canonicalHeadBytes(headDocument({ sequence: next, releases: listed('1.0.0'), ...overrides }));
    const expectCode = async (
      response: request.Test | Promise<request.Response>,
      status: number,
      code: string,
    ) => {
      const result = await response;
      expect({ status: result.status, code: (result.body as { code: string }).code }).toEqual({
        status,
        code,
      });
      return result;
    };

    await expectCode(putHead(envelope(doc(), releaseKey)), 422, 'wrong_key_purpose');
    await expectCode(putHead(envelope(doc(), unregistered)), 422, 'unknown_signing_key');
    const tampered = envelope(doc(), freshness);
    tampered.document = doc({ sequence: next + 5 }).toString('base64url');
    await expectCode(putHead(tampered), 422, 'signature_invalid');
    const pretty = Buffer.from(JSON.stringify(headDocument({ sequence: next }), null, 2));
    await expectCode(putHead(envelope(pretty, freshness)), 422, 'invalid_head');
    const manifest = Buffer.from(
      canonicalJson({ schema: 'shipmap.manifest.v1', applicationId: appId }),
    );
    await expectCode(putHead(envelope(manifest, freshness)), 422, 'invalid_head');
    await expectCode(putHead(envelope(doc({ channel: 'beta' }), freshness)), 422, 'head_mismatch');
    // Beta's own head may not list stable's releases.
    const crossChannel = await expectCode(
      putHead(envelope(doc({ channel: 'beta', sequence: 1 }), freshness), 'beta'),
      422,
      'release_not_permitted',
    );
    expect(crossChannel.body).toMatchObject({
      details: { problems: [{ problem: 'not_in_channel' }] },
    });
    await expectCode(
      putHead(envelope(doc({ sequence: base }), freshness)),
      409,
      'head_sequence_not_newer',
    );
    const future = nowSeconds() + 3600;
    await expectCode(
      putHead(
        envelope(
          doc({
            issuedAt: formatHeadTimestamp(future),
            expiresAt: formatHeadTimestamp(future + DAY),
          }),
          freshness,
        ),
      ),
      422,
      'issued_in_future',
    );
    const past = nowSeconds() - 10 * DAY;
    await expectCode(
      putHead(
        envelope(
          doc({ issuedAt: formatHeadTimestamp(past), expiresAt: formatHeadTimestamp(past + DAY) }),
          freshness,
        ),
      ),
      422,
      'head_expired',
    );
    const notPromoted = await expectCode(
      putHead(envelope(doc({ releases: listed('1.0.0', '1.1.0') }), freshness)),
      422,
      'release_not_permitted',
    );
    expect(notPromoted.body).toMatchObject({
      details: {
        problems: [
          {
            code: 'release_not_permitted',
            releaseId: releases.get('1.1.0')?.id,
            problem: 'not_in_channel',
          },
        ],
      },
    });
    const [entry] = listed('1.0.0');
    if (!entry) throw new Error('missing');
    await expectCode(
      putHead(
        envelope(doc({ releases: [{ ...entry, manifestSha256: 'a'.repeat(64) }] }), freshness),
      ),
      422,
      'release_not_permitted',
    );
    await expectCode(
      putHead({ document: doc().toString('base64url'), signatures: [] }),
      400,
      'validation_failed',
    );
    expect(await storedSequence()).toBe(base);
  });

  it('accepts a head signed by both keys during a rotation and refuses revoked keys', async () => {
    const rotated = await expectStatus(
      nextHead({ releases: listed('1.0.0') }, freshness, freshnessNext),
      200,
    );
    expect((rotated.body as { keyIds: string[] }).keyIds).toEqual([
      freshness.keyId,
      freshnessNext.keyId,
    ]);
    const extra = newKey();
    const registered = (
      await harness
        .as(alice)
        .post(`/v1/applications/${appId}/signing-keys`, {
          name: 'short-lived',
          publicKey: extra.publicKey,
          purpose: 'freshness',
        })
        .expect(201)
    ).body as { id: string };
    await harness.as(alice).post(`/v1/signing-keys/${registered.id}/revoke`).expect(200);
    const refused = await nextHead({ releases: listed('1.0.0') }, extra);
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'signing_key_revoked' });
  });

  it('lets only one of two concurrent uploads of the same sequence win', async () => {
    const sequence = (await storedSequence()) + 1;
    const bytesA = canonicalHeadBytes(headDocument({ sequence, releases: listed('1.0.0') }));
    const bytesB = canonicalHeadBytes(
      headDocument({ sequence, releases: listed('1.0.0'), expiresAt: headDocument().expiresAt }),
    );
    const results = await Promise.all([
      putHead(envelope(bytesA, freshness)),
      putHead(envelope(Buffer.concat([bytesB]), freshnessNext)),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(await storedSequence()).toBe(sequence);
  });

  it('sends the current head in every update-check status and only once one exists', async () => {
    const stored = (await ci().get(headPath('stable')).expect(200)).body as {
      head: { envelope: Envelope };
    };
    const old = await register('0.1.0');
    const offer = await check(old, '0.1.0');
    expect(offer).toMatchObject({ status: 'update_available', version: '1.0.0' });
    expect(offer.head).toEqual(stored.head.envelope);
    const current = await register('1.0.0');
    expect(await check(current, '1.0.0')).toEqual({
      status: 'up_to_date',
      head: stored.head.envelope,
    });
    // A channel without a head keeps the pre-ADR 0021 response shape.
    const beta = await register('1.0.0', 'beta');
    expect(await check(beta, '1.0.0')).toEqual({ status: 'up_to_date' });
  });

  it('narrows offers to the head in enforce mode only', async () => {
    await ship('1.2.0', stableId); // promoted and approved, not yet in the head
    const c = await register('1.0.0');
    await setMode('monitor');
    expect(await check(c, '1.0.0')).toMatchObject({ status: 'update_available', version: '1.2.0' });

    await setMode('enforce');
    expect(await check(c, '1.0.0')).toMatchObject({ status: 'up_to_date' });
    const older = await register('0.5.0');
    expect(await check(older, '0.5.0')).toMatchObject({
      status: 'update_available',
      version: '1.0.0',
    });
    const v120 = releases.get('1.2.0');
    const denied = (
      await harness
        .as(c.credential)
        .post('/v1/client/updates/authorize', { releaseId: v120?.id })
        .expect(200)
    ).body as { authorized: boolean };
    expect(denied.authorized).toBe(false);

    await expectStatus(nextHead({ releases: listed('1.0.0', '1.2.0') }), 200);
    expect(await check(c, '1.0.0')).toMatchObject({ status: 'update_available', version: '1.2.0' });

    // A channel with no head offers nothing in enforce mode.
    await ship('2.0.0', betaId);
    const beta = await register('1.0.0', 'beta');
    expect(await check(beta, '1.0.0')).toEqual({ status: 'up_to_date' });
    await setMode('off');
    expect(await check(beta, '1.0.0')).toMatchObject({ status: 'update_available' });
  });

  it('changes the freshness mode only with applications.manage and audits it', async () => {
    await ci().patch(`/v1/applications/${appId}`, { freshnessMode: 'enforce' }).expect(403);
    await harness
      .as(viewer)
      .patch(`/v1/applications/${appId}`, { freshnessMode: 'enforce' })
      .expect(403);
    await harness
      .as(alice)
      .patch(`/v1/applications/${appId}`, { freshnessMode: 'sometimes' })
      .expect(400);
    const updated = (
      await harness
        .as(alice)
        .patch(`/v1/applications/${appId}`, { freshnessMode: 'monitor' })
        .expect(200)
    ).body as { freshnessMode: string };
    expect(updated.freshnessMode).toBe('monitor');
    const entry = (
      (await harness.as(alice).get(`/v1/organizations/${orgId}/audit`).expect(200)).body as {
        items: { action: string; details: { before?: unknown; after?: unknown } }[];
      }
    ).items.find((item) => item.action === 'application.updated');
    expect(entry?.details).toMatchObject({
      before: { freshnessMode: 'off' },
      after: { freshnessMode: 'monitor' },
    });
    await setMode('off');
  });

  it('records refresh_needed when the permitted set of a headed channel changes', async () => {
    await harness.dataSource.query(
      `DELETE FROM outbox WHERE event_type = 'channel_head.refresh_needed'`,
    );
    await ship('1.3.0', stableId);
    const v130 = releases.get('1.3.0');
    await ci().post(`/v1/channels/${stableId}/releases/${v130?.id}/withdraw`).expect(204);
    await ci()
      .post(`/v1/releases/${releases.get('1.2.0')?.id}/revoke`, { reason: 'bad build' })
      .expect(200);
    const events = await outboxEvents('channel_head.refresh_needed');
    expect(
      events.map((event) => [event.reason, (event.release as { version: string }).version]),
    ).toEqual([
      ['promoted', '1.3.0'],
      ['withdrawn', '1.3.0'],
      ['revoked', '1.2.0'],
    ]);
    expect(events[0]).toMatchObject({
      channel: { slug: 'stable' },
      head: { sequence: await storedSequence() },
    });

    // Beta has no head and the mode is off: nothing to refresh.
    await harness.dataSource.query(
      `DELETE FROM outbox WHERE event_type = 'channel_head.refresh_needed'`,
    );
    await ship('2.1.0', betaId);
    expect(await outboxEvents('channel_head.refresh_needed')).toEqual([]);

    // The draft marks the revoked release as no longer permitted.
    const draft = (await ci().get(headPath('stable', 'head-draft')).expect(200)).body as {
      previous: { releases: { version: string; status: string; permitted: boolean }[] };
      releases: HeadRelease[];
    };
    expect(draft.previous.releases.find((release) => release.version === '1.2.0')).toMatchObject({
      status: 'revoked',
      permitted: false,
    });
    expect(draft.releases.map((release) => release.version)).toEqual(['1.0.0']);
  });

  it('reports the current head once as expiring and once as expired, by webhook event and alert', async () => {
    await harness.dataSource.query(`DELETE FROM outbox`);
    await expectStatus(nextHead({ releases: listed('1.0.0') }), 200);
    const expiresAt = new Date(headDocument().expiresAt);
    const at = (offsetSeconds: number) => new Date(expiresAt.getTime() + offsetSeconds * 1000);

    expect(await recordExpiringHeads(harness.dataSource, at(-4 * DAY))).toBe(0);
    expect(await recordExpiringHeads(harness.dataSource, at(-2 * DAY))).toBe(1);
    expect(await recordExpiringHeads(harness.dataSource, at(-1 * DAY))).toBe(0);
    expect(await recordExpiringHeads(harness.dataSource, at(3600))).toBe(1);
    expect(await recordExpiringHeads(harness.dataSource, at(7200))).toBe(0);
    const events = await outboxEvents('channel_head.expiring');
    expect(events.map((event) => event.expired)).toEqual([false, true]);

    const run = await fanOutAlerts(harness.dataSource, at(7200), {
      publicUrl: 'https://shipmap.example.test',
    });
    expect(run.events).toBe(2);
    const mails = (await harness.dataSource.query(
      `SELECT subject, recipient FROM email_messages WHERE kind = 'alert' ORDER BY created_at`,
    )) as { subject: string; recipient: string }[];
    expect(mails.map((mail) => mail.subject)).toEqual([
      expect.stringContaining('The signed head of Stable expires'),
      expect.stringContaining('The signed head of Stable expired'),
    ]);
    expect(mails.every((mail) => mail.recipient === 'owner@example.test')).toBe(true);
  });

  it('serves an expired head but offers nothing from it in enforce mode', async () => {
    await ship('1.4.0', stableId);
    await expectStatus(
      nextHead({
        releases: listed('1.0.0', '1.4.0'),
        expiresAt: formatHeadTimestamp(nowSeconds() + 3 * DAY),
      }),
      200,
    );
    await setMode('enforce');
    const c = await register('1.0.0');
    expect(await check(c, '1.0.0')).toMatchObject({ status: 'update_available', version: '1.4.0' });

    harness.clock.advance(4 * DAY * 1000);
    const stale = await check(c, '1.0.0');
    expect(stale.status).toBe('up_to_date');
    expect(stale.head).toBeDefined();
    const v140 = releases.get('1.4.0');
    const denied = (
      await harness
        .as(c.credential)
        .post('/v1/client/updates/authorize', { releaseId: v140?.id })
        .expect(200)
    ).body as { authorized: boolean };
    expect(denied.authorized).toBe(false);
    // Back to today (the dashboard session would have expired by now);
    // monitor never narrows, whatever the head says.
    harness.clock.reset();
    await setMode('monitor');
    expect(await check(c, '1.0.0')).toMatchObject({ status: 'update_available' });
    await setMode('off');
  });

  it('keeps the sequence when a channel is deleted and created again under the same slug', async () => {
    const create = async () =>
      (
        (
          await harness
            .as(alice)
            .post(`/v1/applications/${appId}/channels`, {
              slug: 'gamma',
              name: 'Gamma',
              visibility: 'public',
            })
            .expect(201)
        ).body as { id: string }
      ).id;
    const gamma = await create();
    const old = envelope(
      canonicalHeadBytes(headDocument({ channel: 'gamma', sequence: 5 })),
      freshness,
    );
    await expectStatus(putHead(old, 'gamma'), 200);
    await harness.as(alice).delete(`/v1/channels/${gamma}?confirm=gamma`).expect(200);
    await create();
    // The genuine older head cannot come back under the recreated channel.
    const replayed = await putHead(old, 'gamma');
    expect(replayed.status).toBe(409);
    expect(replayed.body).toMatchObject({ code: 'head_sequence_not_newer' });
    await expectStatus(
      putHead(
        envelope(canonicalHeadBytes(headDocument({ channel: 'gamma', sequence: 6 })), freshness),
        'gamma',
      ),
      200,
    );
  });

  it('resets a jammed sequence only for owners and admins, confirmed, and audits it', async () => {
    const top = Number.MAX_SAFE_INTEGER;
    const gammaHead = (sequence: number) =>
      putHead(
        envelope(canonicalHeadBytes(headDocument({ channel: 'gamma', sequence })), freshness),
        'gamma',
      );
    await expectStatus(gammaHead(top), 200);
    await expectStatus(gammaHead(1), 409);

    const reset = `${headPath('gamma', 'head/reset-sequence')}?confirm=gamma`;
    await ci().post(reset).expect(403);
    await harness.as(viewer).post(reset).expect(403);
    await harness
      .as(alice)
      .post(`${headPath('gamma', 'head/reset-sequence')}?confirm=stable`)
      .expect(422);
    await harness
      .as(alice)
      .post(`${headPath('gamma', 'head/reset-sequence')}`)
      .expect(400);
    const status = (await harness.as(alice).post(reset).expect(200)).body as {
      head: unknown;
    };
    expect(status.head).toBeNull();
    const [audit] = await harness.dataSource.query<{ details: Record<string, unknown> }[]>(
      `SELECT details FROM audit_logs WHERE action = 'channel_head.sequence_reset'`,
    );
    expect(audit?.details).toMatchObject({
      channel: 'gamma',
      previousSequence: top,
      removedHeads: 2,
    });
    await expectStatus(gammaHead(1), 200);
  });

  it('enforces permissions and API-key scopes on head routes', async () => {
    const body = envelope(
      canonicalHeadBytes(
        headDocument({ sequence: (await storedSequence()) + 1, releases: listed('1.0.0') }),
      ),
      freshness,
    );
    await harness.as(viewer).get(headPath('stable')).expect(200);
    await harness.as(viewer).get(headPath('stable', 'heads')).expect(200);
    await harness.as(viewer).get(headPath('stable', 'head-draft')).expect(403);
    await harness.as(viewer).put(headPath('stable'), body).expect(403);
    await harness.as(readOnlyKey).get(headPath('stable')).expect(200);
    await harness.as(readOnlyKey).put(headPath('stable'), body).expect(403);
    await harness.as(readOnlyKey).get(headPath('stable', 'head-draft')).expect(403);
    await ci().get(headPath('unknown-channel')).expect(404);
    await ci().get(headPath('Not_A_Slug')).expect(400);
    const history = (
      await ci()
        .get(`${headPath('stable', 'heads')}?limit=2`)
        .expect(200)
    ).body as { items: { sequence: number }[]; nextCursor: string | null };
    expect(history.items.map((item) => item.sequence)).toEqual([
      await storedSequence(),
      (await storedSequence()) - 1,
    ]);
    expect(history.nextCursor).not.toBeNull();
  });

  it('never lets another tenant read or write heads (cross-tenant probes)', async () => {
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
          .post(`/v1/organizations/${otherOrg}/applications`, { slug: 'desk', name: 'Desk' })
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
    const body = envelope(canonicalHeadBytes(headDocument({ sequence: 999 })), freshness);
    for (const intruder of [harness.as(bob), harness.as(foreignKey)]) {
      for (const probe of [
        intruder.get(headPath('stable')),
        intruder.get(headPath('stable', 'heads')),
        intruder.get(headPath('stable', 'head-draft')),
        intruder.put(headPath('stable'), body),
        intruder.post(`${headPath('stable', 'head/reset-sequence')}?confirm=stable`),
      ]) {
        const response = await probe;
        expect(response.status).toBe(404);
        expect(response.body).toMatchObject({ code: 'not_found' });
      }
    }
    // Their own application's channel named "stable" is theirs, never ours.
    await harness
      .as(foreignKey)
      .get(headPath('stable', 'head', otherApp))
      .expect(200);
    expect(await storedSequence()).toBeLessThan(999);
  });
});

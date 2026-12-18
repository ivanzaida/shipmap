import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BucketAlreadyOwnedByYou, CreateBucketCommand } from '@aws-sdk/client-s3';
import {
  deliverDueWebhooks,
  fanOutWebhookEvents,
  runDueRollouts,
  type WebhookSender,
} from '@shipmap/database';
import {
  WEBHOOK_MAX_ATTEMPTS,
  canonicalJson,
  decodePublicKey,
  bodySignature,
  signingKeyId,
  verifyWebhookSignature,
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

interface Received {
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json: { id: string; type: string; applicationId: string; data: Record<string, unknown> };
}

/** ADR 0011: webhooks, the pause hook and their tenant isolation. */
describeIntegration(
  'crash-tool integration: webhooks and pause hook (HTTP + PostgreSQL + S3)',
  () => {
    let harness: Harness;
    let owner: Session;
    let stranger: Session;
    let orgId: string;
    let appId: string;
    let stable: string;
    let ciKey: string;
    let server: Server;
    let hookUrl: string;
    let status = 204;
    const received: Received[] = [];
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const publicKeyB64 = publicKey.export({ format: 'jwk' }).x ?? '';
    const raw = decodePublicKey(publicKeyB64);
    if (!raw) {
      throw new Error('test key does not decode');
    }
    const keyId = signingKeyId(raw);

    /** Delivers through a real HTTP request to the local receiver. */
    const sender: WebhookSender = async (req) => {
      try {
        const response = await fetch(req.url, {
          method: 'POST',
          headers: req.headers,
          body: req.body,
        });
        return { status: response.status };
      } catch {
        return { error: 'request_failed' };
      }
    };
    const pump = async (now = new Date()) => {
      await fanOutWebhookEvents(harness.dataSource, now);
      return deliverDueWebhooks(harness.dataSource, now, sender);
    };

    async function publish(version: string): Promise<string> {
      const ci = harness.as(ciKey);
      const releaseId = (
        (await ci.post(`/v1/applications/${appId}/releases`, { version }).expect(201)).body as {
          id: string;
        }
      ).id;
      const bytes = Buffer.from(`installer ${version}`);
      const prepared = (
        await ci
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
      await ci.post(`/v1/artifacts/${prepared.artifact.id}/finalize`).expect(202);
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
      await ci
        .post(`/v1/releases/${releaseId}/publish`, {
          manifest: manifest.toString('base64url'),
          signature: sign(null, manifest, privateKey).toString('base64url'),
          keyId,
        })
        .expect(200);
      return releaseId;
    }

    async function member(email: string, role: string): Promise<Session> {
      await harness.createUser(email);
      await harness
        .as(owner)
        .post(`/v1/organizations/${orgId}/members`, { email, role })
        .expect(201);
      return harness.login(email);
    }

    async function key(scopes: string[]): Promise<string> {
      return (
        (
          await harness
            .as(owner)
            .post(`/v1/applications/${appId}/api-keys`, { name: 'k', scopes, expiresInDays: 1 })
            .expect(201)
        ).body as { secret: string }
      ).secret;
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
      server = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk: Buffer) => (body += chunk.toString()));
        req.on('end', () => {
          received.push({ headers: req.headers, body, json: JSON.parse(body) as Received['json'] });
          res.writeHead(status).end();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      hookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/shipmap/t0ken-in-path`;

      // The receiver is local, so this suite allows private targets and http.
      harness = await startHarness(
        testConfig({ WEBHOOK_ALLOW_PRIVATE_TARGETS: true, WEBHOOK_ALLOW_INSECURE_HTTP: true }),
      );
      await harness.createUser('owner@example.test');
      owner = await harness.login('owner@example.test');
      await harness.createUser('stranger@example.test');
      stranger = await harness.login('stranger@example.test');
      await harness
        .as(stranger)
        .post('/v1/organizations', { slug: 'other', name: 'Other' })
        .expect(201);
      orgId = (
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
      stable = app.defaultChannelId;
      await harness
        .as(owner)
        .post(`/v1/applications/${appId}/signing-keys`, { name: 'k', publicKey: publicKeyB64 })
        .expect(201);
      ciKey = await key(['releases.read', 'releases.write', 'releases.publish']);
    }, 60_000);

    afterAll(async () => {
      await harness?.close();
      server?.closeAllConnections();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    });

    beforeEach(() => {
      received.length = 0;
      status = 204;
    });

    describe('webhook management', () => {
      it('shows the secret once, validates input and caps endpoints per application', async () => {
        const created = await harness
          .as(owner)
          .post(`/v1/applications/${appId}/webhooks`, {
            url: hookUrl,
            description: 'crash tool',
            eventTypes: ['release.published'],
          })
          .expect(201);
        const body = created.body as { endpoint: { id: string }; secret: string };
        expect(body.secret).toMatch(/^whsec_/);
        const listed = await harness
          .as(owner)
          .get(`/v1/applications/${appId}/webhooks`)
          .expect(200);
        expect(JSON.stringify(listed.body)).not.toContain(body.secret);

        const rotated = await harness
          .as(owner)
          .post(`/v1/webhooks/${body.endpoint.id}/rotate-secret`)
          .expect(200);
        expect((rotated.body as { secret: string }).secret).not.toBe(body.secret);

        for (const bad of [
          { url: 'ftp://example.com/x', eventTypes: ['release.published'] },
          { url: 'https://user:pw@example.com/x', eventTypes: ['release.published'] },
          { url: hookUrl, eventTypes: [] },
          { url: hookUrl, eventTypes: ['crash.reported'] },
          { url: hookUrl, eventTypes: ['release.published', 'release.published'] },
        ]) {
          await harness.as(owner).post(`/v1/applications/${appId}/webhooks`, bad).expect(400);
        }

        // The audit log keeps the host only: the URL path may be a token.
        const audit = await harness.dataSource.query<{ details: unknown }[]>(
          `SELECT details FROM audit_logs WHERE action LIKE 'webhook.%'`,
        );
        expect(audit.length).toBeGreaterThanOrEqual(2);
        expect(JSON.stringify(audit)).not.toContain('t0ken-in-path');
        expect(JSON.stringify(audit)).not.toContain('whsec_');

        for (let i = 0; i < 9; i += 1) {
          await harness
            .as(owner)
            .post(`/v1/applications/${appId}/webhooks`, {
              url: hookUrl,
              eventTypes: ['rollout.paused'],
            })
            .expect(201);
        }
        const limited = await harness
          .as(owner)
          .post(`/v1/applications/${appId}/webhooks`, {
            url: hookUrl,
            eventTypes: ['rollout.paused'],
          })
          .expect(409);
        expect(limited.body).toMatchObject({ code: 'webhook_limit_reached' });

        // Clean up so later tests start with no endpoints.
        const all = (await harness.as(owner).get(`/v1/applications/${appId}/webhooks`).expect(200))
          .body as { id: string }[];
        for (const endpoint of all) {
          await harness.as(owner).delete(`/v1/webhooks/${endpoint.id}`).expect(204);
        }
      });

      it('is limited to owners and admins with a user session, within their tenant', async () => {
        const id = (
          (
            await harness
              .as(owner)
              .post(`/v1/applications/${appId}/webhooks`, {
                url: hookUrl,
                eventTypes: ['release.published'],
              })
              .expect(201)
          ).body as { endpoint: { id: string } }
        ).endpoint.id;
        const publisher = await member('publisher@example.test', 'publisher');
        await harness.as(publisher).get(`/v1/applications/${appId}/webhooks`).expect(403);
        await harness.as(publisher).patch(`/v1/webhooks/${id}`, { enabled: false }).expect(403);
        await harness.as(ciKey).get(`/v1/applications/${appId}/webhooks`).expect(403);

        // Cross-tenant probes: everything about another tenant's webhook is 404.
        const probes: [string, string, object?][] = [
          ['get', `/v1/applications/${appId}/webhooks`],
          [
            'post',
            `/v1/applications/${appId}/webhooks`,
            { url: hookUrl, eventTypes: ['release.published'] },
          ],
          ['patch', `/v1/webhooks/${id}`, { enabled: false }],
          ['delete', `/v1/webhooks/${id}`],
          ['post', `/v1/webhooks/${id}/rotate-secret`],
          ['get', `/v1/webhooks/${id}/deliveries`],
          ['post', `/v1/webhooks/${id}/ping`],
        ];
        for (const [method, path, body] of probes) {
          const as = harness.as(stranger);
          const call =
            method === 'get'
              ? as.get(path)
              : method === 'delete'
                ? as.delete(path)
                : method === 'patch'
                  ? as.patch(path, body)
                  : as.post(path, body);
          await call.expect(404);
        }
        await harness.as(owner).delete(`/v1/webhooks/${id}`).expect(204);
        await harness.as(owner).get(`/v1/webhooks/${randomUUID()}/deliveries`).expect(404);
      });
    });

    describe('delivery', () => {
      let secret: string;
      let webhookId: string;

      beforeAll(async () => {
        const created = (
          await harness
            .as(owner)
            .post(`/v1/applications/${appId}/webhooks`, {
              url: hookUrl,
              eventTypes: [
                'release.published',
                'rollout.started',
                'rollout.completed',
                'rollout.advanced',
              ],
            })
            .expect(201)
        ).body as { endpoint: { id: string }; secret: string };
        secret = created.secret;
        webhookId = created.endpoint.id;
        await pump();
        received.length = 0;
      });

      it('delivers signed events for subscribed state changes only', async () => {
        const releaseId = await publish('1.0.0');
        await harness
          .as(owner)
          .post(`/v1/channels/${stable}/rollouts`, { releaseId, percentageBps: 10000 })
          .expect(201);
        const run = await pump();
        expect(run.delivered).toBe(3);

        const types = received.map((r) => r.json.type).sort();
        expect(types).toEqual(['release.published', 'rollout.completed', 'rollout.started']);
        for (const delivery of received) {
          const signature = String(delivery.headers['shipmap-signature']);
          expect(verifyWebhookSignature(secret, signature, delivery.body, new Date())).toBe(true);
          expect(verifyWebhookSignature('whsec_wrong', signature, delivery.body, new Date())).toBe(
            false,
          );
          expect(delivery.headers['shipmap-event']).toBe(delivery.json.type);
          expect(delivery.json.applicationId).toBe(appId);
          expect(delivery.body).not.toContain('whsec_');
        }
        const completed = received.find((r) => r.json.type === 'rollout.completed');
        expect(completed?.json.data).toMatchObject({
          release: { id: releaseId, version: '1.0.0' },
          channel: { id: stable, slug: 'stable' },
          rollout: { status: 'completed', percentageBps: 10000, kind: 'fixed' },
        });

        // Nothing is delivered twice.
        received.length = 0;
        expect((await pump()).attempted).toBe(0);
        const deliveries = (
          await harness.as(owner).get(`/v1/webhooks/${webhookId}/deliveries?limit=100`).expect(200)
        ).body as { items: { status: string; attempts: number }[] };
        expect(deliveries.items.filter((d) => d.status === 'delivered')).toHaveLength(3);

        // release.revoked is not subscribed: the event exists but is not delivered.
        await harness
          .as(owner)
          .post(`/v1/releases/${releaseId}/revoke`, { reason: 'not subscribed' })
          .expect(200);
        const outbox = await harness.dataSource.query<unknown[]>(
          `SELECT 1 FROM outbox WHERE event_type = 'release.revoked'`,
        );
        expect(outbox).toHaveLength(1);
        expect((await pump()).attempted).toBe(0);
        expect(received).toHaveLength(0);
      });

      it('records scheduler decisions as events', async () => {
        const releaseId = await publish('1.1.0');
        const rollout = (
          await harness
            .as(owner)
            .post(`/v1/channels/${stable}/rollouts`, {
              releaseId,
              policy: {
                stages: [
                  { targetBps: 1000, minimumDurationSeconds: 60 },
                  { targetBps: 10000, minimumDurationSeconds: 0 },
                ],
              },
            })
            .expect(201)
        ).body as { id: string };
        await runDueRollouts(harness.dataSource, new Date(Date.now() + 120_000));
        await pump();
        const advanced = received.find(
          (r) => r.json.type === 'rollout.advanced' || r.json.type === 'rollout.completed',
        );
        expect(advanced?.json.data).toMatchObject({
          rollout: { id: rollout.id },
          decision: { by: 'scheduler' },
        });
      });

      it('retries failures with backoff and gives up after the last attempt', async () => {
        status = 500;
        await harness.as(owner).post(`/v1/webhooks/${webhookId}/ping`).expect(202);
        let at = new Date();
        for (let attempt = 1; attempt <= WEBHOOK_MAX_ATTEMPTS; attempt += 1) {
          const run = await pump(at);
          expect(run.attempted).toBe(1);
          at = new Date(at.getTime() + 13 * 3_600_000);
        }
        const page = (
          await harness.as(owner).get(`/v1/webhooks/${webhookId}/deliveries?limit=1`).expect(200)
        ).body as {
          items: { eventType: string; status: string; attempts: number; lastStatusCode: number }[];
        };
        expect(page.items[0]).toMatchObject({
          eventType: 'webhook.ping',
          status: 'failed',
          attempts: WEBHOOK_MAX_ATTEMPTS,
          lastStatusCode: 500,
        });
        expect(received).toHaveLength(WEBHOOK_MAX_ATTEMPTS);
        expect((await pump(new Date(at.getTime() + 86_400_000))).attempted).toBe(0);
      });

      it('marks deliveries of a disabled endpoint as failed without sending', async () => {
        await harness.as(owner).post(`/v1/webhooks/${webhookId}/ping`).expect(202);
        await harness.as(owner).patch(`/v1/webhooks/${webhookId}`, { enabled: false }).expect(200);
        const run = await pump();
        expect(run).toMatchObject({ attempted: 0, failed: 1 });
        expect(received).toHaveLength(0);
        await harness.as(owner).patch(`/v1/webhooks/${webhookId}`, { enabled: true }).expect(200);
      });
    });

    describe('incoming webhooks', () => {
      const call = (
        token: string,
        body = '{"action":"triggered"}',
        headers: Record<string, string> = {},
      ) =>
        request(harness.server)
          .post(`/v1/hooks/in/${token}`)
          .set({ 'content-type': 'application/json', ...headers })
          .send(body);
      const create = async (body: object) =>
        (
          await harness
            .as(owner)
            .post(`/v1/applications/${appId}/incoming-webhooks`, body)
            .expect(201)
        ).body as {
          webhook: { id: string; signatureHeader: string | null };
          token: string;
          path: string;
        };
      const startRollout = async (version: string) => {
        const releaseId = await publish(version);
        return (
          (
            await harness
              .as(owner)
              .post(`/v1/channels/${stable}/rollouts`, { releaseId, percentageBps: 500 })
              .expect(201)
          ).body as { id: string }
        ).id;
      };
      const status = async (rolloutId: string) =>
        (
          (await harness.as(owner).get(`/v1/rollouts/${rolloutId}`).expect(200)).body as {
            status: string;
          }
        ).status;

      it('shows the URL once and stores only a hash of its token', async () => {
        const created = await create({
          name: 'Sentry crash spike',
          eventType: 'crash_spike',
          channelId: stable,
        });
        expect(created.token).toMatch(/^whin_[A-Za-z0-9_-]{43}$/);
        expect(created.path).toBe(`/v1/hooks/in/${created.token}`);
        expect(created.webhook.signatureHeader).toBeNull();
        const listed = await harness
          .as(owner)
          .get(`/v1/applications/${appId}/incoming-webhooks`)
          .expect(200);
        expect(JSON.stringify(listed.body)).not.toContain(created.token);
        const rows = await harness.dataSource.query<{ token_hash: string }[]>(
          'SELECT token_hash FROM incoming_webhooks WHERE id = $1',
          [created.webhook.id],
        );
        expect(rows[0]?.token_hash).toBe(sha256(Buffer.from(created.token)));
        const audit = await harness.dataSource.query<unknown[]>(
          `SELECT details FROM audit_logs WHERE action LIKE 'incoming_webhook.%'`,
        );
        expect(JSON.stringify(audit)).not.toContain(created.token);

        const otherApp = (
          (
            await harness
              .as(owner)
              .post(`/v1/organizations/${orgId}/applications`, { slug: 'other-app', name: 'Other' })
              .expect(201)
          ).body as { defaultChannelId: string }
        ).defaultChannelId;
        await harness
          .as(owner)
          .post(`/v1/applications/${appId}/incoming-webhooks`, {
            name: 'x',
            eventType: 'crash_spike',
            channelId: otherApp,
          })
          .expect(400);
        for (const bad of [
          { name: 'x', channelId: stable },
          { name: 'x', eventType: 'deploy_finished', channelId: stable },
          {
            name: 'x',
            eventType: 'crash_spike',
            channelId: stable,
            signature: { header: 'X-Sig', secret: 'short' },
          },
          {
            name: 'x',
            eventType: 'crash_spike',
            channelId: stable,
            signature: { header: 'Authorization', secret: 'long-enough-secret' },
          },
          {
            name: 'x',
            eventType: 'crash_spike',
            channelId: stable,
            signature: { header: 'bad header', secret: 'long-enough-secret' },
          },
        ]) {
          await harness
            .as(owner)
            .post(`/v1/applications/${appId}/incoming-webhooks`, bad)
            .expect(400);
        }
        await harness.as(owner);
      });

      it('pauses the running rollout once and never stores the body', async () => {
        const { webhook, token } = await create({
          name: 'Crash spike',
          eventType: 'crash_spike',
          channelId: stable,
        });
        const rolloutId = await startRollout('3.0.0');
        const marker = '{"action":"triggered","culprit":"crash-marker-7f3a in main.rs"}';

        expect((await call(token, marker).expect(200)).body).toEqual({
          eventType: 'crash_spike',
          result: 'paused',
        });
        expect(await status(rolloutId)).toBe('paused');
        expect((await call(token, marker).expect(200)).body).toEqual({
          eventType: 'crash_spike',
          result: 'already_paused',
        });

        const decisions = await harness.dataSource.query<
          { actor_type: string; actor_id: string; reason: string }[]
        >(
          `SELECT actor_type, actor_id, reason FROM rollout_decisions WHERE rollout_id = $1 AND decision = 'paused'`,
          [rolloutId],
        );
        expect(decisions).toEqual([
          {
            actor_type: 'incoming_webhook',
            actor_id: webhook.id,
            reason: 'Crash spike reported via incoming webhook "Crash spike"',
          },
        ]);
        const audit = await harness.dataSource.query<{ actor_type: string }[]>(
          `SELECT actor_type FROM audit_logs WHERE action = 'rollout.paused' AND resource_id = $1`,
          [rolloutId],
        );
        expect(audit).toEqual([{ actor_type: 'incoming_webhook' }]);
        const event = await harness.dataSource.query<
          { payload: { data: { decision: { by: string } } } }[]
        >(
          `SELECT payload FROM outbox WHERE event_type = 'rollout.paused' AND payload->'data'->'rollout'->>'id' = $1`,
          [rolloutId],
        );
        expect(event[0]?.payload.data.decision.by).toBe('incoming_webhook');

        // The alert body appears nowhere in Shipmap.
        for (const [table, column] of [
          ['audit_logs', 'details'],
          ['rollout_decisions', 'details'],
          ['rollout_decisions', 'reason'],
          ['outbox', 'payload'],
          ['incoming_webhooks', 'name'],
        ] as const) {
          const hits = await harness.dataSource.query<unknown[]>(
            `SELECT 1 FROM ${table} WHERE ${column}::text LIKE '%crash-marker-7f3a%'`,
          );
          expect(hits).toHaveLength(0);
        }

        await harness.as(owner).post(`/v1/rollouts/${rolloutId}/cancel`, {}).expect(200);
        expect((await call(token).expect(200)).body).toEqual({
          eventType: 'crash_spike',
          result: 'no_running_rollout',
        });
        const listed = (
          await harness.as(owner).get(`/v1/applications/${appId}/incoming-webhooks`).expect(200)
        ).body as { id: string; lastResult: string; lastCalledAt: string }[];
        expect(listed.find((w) => w.id === webhook.id)).toMatchObject({
          lastResult: 'no_running_rollout',
        });
      });

      it('requires a valid body signature in the configured header when one is set', async () => {
        // Sentry, for example, sends hex HMAC-SHA256 of the body in Sentry-Hook-Signature.
        const secret = 'sentry-client-secret-123';
        const { webhook, token } = await create({
          name: 'Sentry',
          eventType: 'crash_spike',
          channelId: stable,
          signature: { header: 'Sentry-Hook-Signature', secret },
        });
        expect(webhook.signatureHeader).toBe('Sentry-Hook-Signature');
        const rolloutId = await startRollout('3.1.0');
        const body = '{"action":"triggered","data":{}}';

        await call(token, body).expect(401);
        await call(token, body, {
          'sentry-hook-signature': bodySignature('wrong-secret-xx', Buffer.from(body)),
        }).expect(401);
        await call(token, `${body} `, {
          'sentry-hook-signature': bodySignature(secret, Buffer.from(body)),
        }).expect(401);
        expect(await status(rolloutId)).toBe('running');
        const rejected = (
          await harness.as(owner).get(`/v1/applications/${appId}/incoming-webhooks`).expect(200)
        ).body as { id: string; lastResult: string }[];
        expect(rejected.find((w) => w.id === webhook.id)?.lastResult).toBe('rejected_signature');

        const ok = await call(token, body, {
          'sentry-hook-signature': bodySignature(secret, Buffer.from(body)),
        }).expect(200);
        expect(ok.body).toEqual({ eventType: 'crash_spike', result: 'paused' });
        // Any content type works: the body is only hashed.
        await harness.as(owner).post(`/v1/rollouts/${rolloutId}/cancel`, {}).expect(200);
        await request(harness.server)
          .post(`/v1/hooks/in/${token}`)
          .set({
            'content-type': 'text/plain',
            'sentry-hook-signature': bodySignature(secret, Buffer.from('ping')),
          })
          .send('ping')
          .expect(200);

        const updated = await harness
          .as(owner)
          .patch(`/v1/incoming-webhooks/${webhook.id}`, {
            signature: { header: 'X-Hub-Signature-Hex', secret: 'another-tool-secret' },
          })
          .expect(200);
        expect((updated.body as { signatureHeader: string }).signatureHeader).toBe(
          'X-Hub-Signature-Hex',
        );
        // Any tool works: the old header no longer counts, the configured one does.
        await call(token, body, {
          'sentry-hook-signature': bodySignature(secret, Buffer.from(body)),
        }).expect(401);
        await call(token, body, {
          'x-hub-signature-hex': bodySignature('another-tool-secret', Buffer.from(body)),
        }).expect(200);
        const cleared = await harness
          .as(owner)
          .patch(`/v1/incoming-webhooks/${webhook.id}`, { signature: null })
          .expect(200);
        expect((cleared.body as { signatureHeader: string | null }).signatureHeader).toBeNull();
        await call(token).expect(200);
      });

      it('answers 404 for unknown, disabled and rotated URLs and rate limits calls', async () => {
        await call(`whin_${'A'.repeat(43)}`).expect(404);
        await call('not-a-token').expect(404);
        const { webhook, token } = await create({
          name: 'Rotating',
          eventType: 'crash_spike',
          channelId: stable,
        });
        await harness
          .as(owner)
          .patch(`/v1/incoming-webhooks/${webhook.id}`, { enabled: false })
          .expect(200);
        await call(token).expect(404);
        await harness
          .as(owner)
          .patch(`/v1/incoming-webhooks/${webhook.id}`, { enabled: true })
          .expect(200);
        await call(token).expect(200);

        const rotated = (
          await harness
            .as(owner)
            .post(`/v1/incoming-webhooks/${webhook.id}/rotate-token`)
            .expect(200)
        ).body as { token: string };
        expect(rotated.token).not.toBe(token);
        await call(token).expect(404);

        const statuses: number[] = [];
        for (let i = 0; i < 61; i += 1) {
          statuses.push((await call(rotated.token)).status);
        }
        expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
        expect(statuses[60]).toBe(429);

        await harness.as(owner).delete(`/v1/incoming-webhooks/${webhook.id}`).expect(204);
        await harness.as(owner).delete(`/v1/incoming-webhooks/${webhook.id}`).expect(404);
      });

      it('is managed by owners and admins only, within their tenant', async () => {
        const { webhook } = await create({
          name: 'Tenancy',
          eventType: 'crash_spike',
          channelId: stable,
        });
        const publisher = await harness.login('publisher@example.test');
        await harness.as(publisher).get(`/v1/applications/${appId}/incoming-webhooks`).expect(403);
        await harness
          .as(publisher)
          .patch(`/v1/incoming-webhooks/${webhook.id}`, { enabled: false })
          .expect(403);
        await harness.as(ciKey).get(`/v1/applications/${appId}/incoming-webhooks`).expect(403);
        const probes: [string, string, object?][] = [
          ['get', `/v1/applications/${appId}/incoming-webhooks`],
          [
            'post',
            `/v1/applications/${appId}/incoming-webhooks`,
            { name: 'x', eventType: 'crash_spike', channelId: stable },
          ],
          ['patch', `/v1/incoming-webhooks/${webhook.id}`, { enabled: false }],
          ['delete', `/v1/incoming-webhooks/${webhook.id}`],
          ['post', `/v1/incoming-webhooks/${webhook.id}/rotate-token`],
        ];
        for (const [method, path, body] of probes) {
          const as = harness.as(stranger);
          const res =
            method === 'get'
              ? as.get(path)
              : method === 'delete'
                ? as.delete(path)
                : method === 'patch'
                  ? as.patch(path, body)
                  : as.post(path, body);
          await res.expect(404);
        }
      });
    });
  },
);

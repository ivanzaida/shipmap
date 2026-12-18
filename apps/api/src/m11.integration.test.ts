import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { bootstrapOwner } from './bootstrap/bootstrap-owner';
import { grantInstanceAdmin } from './bootstrap/grant-instance-admin';
import {
  PASSWORD,
  TEST_DATABASE_URL,
  startHarness,
  testConfig,
  type Harness,
  type Session,
} from './test-support/integration-harness';

const describeIntegration = TEST_DATABASE_URL !== '' ? describe : describe.skip;
const PUBLIC_URL = 'https://shipmap.example.test';
const NEW_PASSWORD = 'a brand new long passphrase';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

interface AdminUserBody {
  id: string;
  email: string;
  status: string;
  instanceAdmin: boolean;
  disabledAt: string | null;
}

interface SessionBody {
  id: string;
  createdAt: string;
  lastUsedAt: string | null;
  userAgent: string | null;
  expiresAt: string;
  current: boolean;
}

/**
 * ADR 0018: instance administrators, disabled accounts, password reset
 * without email and the caller's own session list. Email is off here.
 */
describeIntegration('Instance administration and sessions (HTTP + PostgreSQL)', () => {
  let harness: Harness;
  let root: Session;
  let rootId: string;
  let rootOrgId: string;
  let bob: Session;
  let bobId: string;
  let ciKey: string;

  const sessionsOf = async (session: Session): Promise<SessionBody[]> =>
    (
      (await harness.as(session).get('/v1/me/sessions').expect(200)).body as {
        items: SessionBody[];
      }
    ).items;
  const userIdOf = async (email: string): Promise<string> =>
    (
      (
        await harness
          .as(root)
          .get(`/v1/admin/users?q=${encodeURIComponent(email)}`)
          .expect(200)
      ).body as { items: AdminUserBody[] }
    ).items[0]?.id ?? '';
  const refresh = (session: Session) =>
    request(harness.server).post('/v1/auth/refresh').send({ refreshToken: session.refreshToken });
  const login = (email: string, password = PASSWORD) =>
    request(harness.server).post('/v1/auth/login').send({ email, password });
  const auditActions = async (resourceId: string): Promise<string[]> =>
    (
      (await harness.as(root).get(`/v1/admin/audit?resourceId=${resourceId}`).expect(200)).body as {
        items: { action: string }[];
      }
    ).items.map((entry) => entry.action);
  /** A fresh active account with its own session. */
  const person = async (email: string): Promise<{ id: string; session: Session }> => {
    const id = await harness.createUser(email);
    return { id, session: await harness.login(email) };
  };
  const createOrganization = async (session: Session, slug: string): Promise<string> =>
    (
      (await harness.as(session).post('/v1/organizations', { slug, name: slug }).expect(201))
        .body as { id: string }
    ).id;

  beforeAll(async () => {
    harness = await startHarness(testConfig({ PUBLIC_URL }));
    const bootstrap = await bootstrapOwner(
      harness.dataSource,
      (value) => harness.hasher.hash(value),
      {
        email: 'root@example.test',
        displayName: 'Root',
        password: PASSWORD,
        organizationSlug: 'root-org',
        organizationName: 'Root Org',
      },
    );
    rootId = bootstrap.userId;
    rootOrgId = bootstrap.organizationId;
    root = await harness.login('root@example.test');
    ({ id: bobId, session: bob } = await person('bob@example.test'));
    await harness
      .as(root)
      .post(`/v1/organizations/${rootOrgId}/members`, { email: 'bob@example.test', role: 'owner' })
      .expect(201);
    const app = (
      await harness
        .as(root)
        .post(`/v1/organizations/${rootOrgId}/applications`, { slug: 'desk', name: 'Desk' })
        .expect(201)
    ).body as { id: string };
    ciKey = (
      (
        await harness
          .as(root)
          .post(`/v1/applications/${app.id}/api-keys`, {
            name: 'CI',
            scopes: ['releases.read'],
            expiresInDays: 30,
          })
          .expect(201)
      ).body as { secret: string }
    ).secret;
  }, 60_000);

  afterAll(async () => {
    await harness?.close();
  });

  describe('the first administrator', () => {
    it('is the bootstrap owner, and /me says so', async () => {
      const me = (await harness.as(root).get('/v1/me').expect(200)).body as {
        user: { instanceAdmin: boolean };
      };
      expect(me.user.instanceAdmin).toBe(true);
      const other = (await harness.as(bob).get('/v1/me').expect(200)).body as {
        user: { instanceAdmin: boolean };
      };
      expect(other.user.instanceAdmin).toBe(false);
    });

    it('can be granted from the server CLI only to an existing active account, idempotently', async () => {
      const { id } = await person('cli@example.test');
      await expect(grantInstanceAdmin(harness.dataSource, 'CLI@Example.test')).resolves.toEqual({
        userId: id,
        changed: true,
      });
      await expect(grantInstanceAdmin(harness.dataSource, 'cli@example.test')).resolves.toEqual({
        userId: id,
        changed: false,
      });
      await expect(
        grantInstanceAdmin(harness.dataSource, 'nobody@example.test'),
      ).rejects.toMatchObject({ reason: 'not_found' });
      await expect(grantInstanceAdmin(harness.dataSource, 'not an email')).rejects.toMatchObject({
        reason: 'invalid_input',
      });
      await harness
        .as(root)
        .post(`/v1/organizations/${rootOrgId}/members`, {
          email: 'pending-cli@example.test',
          role: 'viewer',
        })
        .expect(201);
      await expect(
        grantInstanceAdmin(harness.dataSource, 'pending-cli@example.test'),
      ).rejects.toMatchObject({ reason: 'not_active' });

      const audit = (await harness.as(root).get(`/v1/admin/audit?resourceId=${id}`).expect(200))
        .body as { items: { action: string; actorType: string; details: unknown }[] };
      expect(audit.items).toEqual([
        expect.objectContaining({
          action: 'user.instance_admin_granted',
          actorType: 'system',
          details: { via: 'cli' },
        }),
      ]);
      await harness.as(root).delete(`/v1/admin/users/${id}/instance-admin`).expect(200);
    });
  });

  describe('access to admin routes', () => {
    const routes = (userId: string): [string, string][] => [
      ['get', '/v1/admin/users'],
      ['get', `/v1/admin/users/${userId}`],
      ['post', `/v1/admin/users/${userId}/disable`],
      ['post', `/v1/admin/users/${userId}/enable`],
      ['put', `/v1/admin/users/${userId}/instance-admin`],
      ['delete', `/v1/admin/users/${userId}/instance-admin`],
      ['post', `/v1/admin/users/${userId}/password-reset`],
      ['get', '/v1/admin/audit'],
    ];
    const call = (token: string | Session, method: string, path: string) => {
      const as = harness.as(token);
      switch (method) {
        case 'get':
          return as.get(path);
        case 'put':
          return as.put(path);
        case 'delete':
          return as.delete(path);
        default:
          return as.post(path);
      }
    };

    it('refuses organization owners who are not instance administrators, even for their own members', async () => {
      // bob owns the root organization, yet holds no instance role.
      for (const target of [rootId, bobId]) {
        for (const [method, path] of routes(target)) {
          const response = await call(bob, method, path).expect(403);
          expect(response.body).toMatchObject({ code: 'instance_admin_required' });
        }
      }
      const detail = (await harness.as(root).get(`/v1/admin/users/${rootId}`).expect(200))
        .body as AdminUserBody;
      expect(detail).toMatchObject({ status: 'active', instanceAdmin: true });
    });

    it('refuses API keys and anonymous callers', async () => {
      for (const [method, path] of routes(bobId)) {
        const response = await call(ciKey, method, path).expect(403);
        expect(response.body).toMatchObject({ code: 'user_credentials_required' });
        await request(harness.server)[method as 'get'](path).expect(401);
      }
    });

    it('validates ids and answers 404 for unknown accounts', async () => {
      await harness.as(root).get('/v1/admin/users/not-a-uuid').expect(400);
      const unknown = randomUUID();
      await harness.as(root).get(`/v1/admin/users/${unknown}`).expect(404);
      await harness.as(root).post(`/v1/admin/users/${unknown}/disable`).expect(404);
      await harness.as(root).post(`/v1/admin/users/${unknown}/enable`).expect(404);
      await harness.as(root).put(`/v1/admin/users/${unknown}/instance-admin`).expect(404);
      await harness.as(root).post(`/v1/admin/users/${unknown}/password-reset`).expect(404);
    });
  });

  describe('account list', () => {
    it('pages and filters accounts, matching search text literally', async () => {
      await person('under_score@example.test');
      await person('underxscore@example.test');
      const all: AdminUserBody[] = [];
      let cursor: string | null = null;
      do {
        const page = (
          await harness
            .as(root)
            .get(`/v1/admin/users?limit=2${cursor ? `&cursor=${cursor}` : ''}`)
            .expect(200)
        ).body as { items: AdminUserBody[]; nextCursor: string | null };
        all.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      expect(all.map((user) => user.email)).toContain('root@example.test');
      expect(new Set(all.map((user) => user.id)).size).toBe(all.length);
      // Each row names its organizations and last sign-in, for the list screen.
      const bobRow = all.find((user) => user.id === bobId) as unknown as {
        memberships: { organizationId: string; organizationName: string; role: string }[];
        lastSignInAt: string | null;
      };
      expect(bobRow.memberships).toEqual([
        expect.objectContaining({
          organizationId: rootOrgId,
          organizationName: 'Root Org',
          role: 'owner',
        }),
      ]);
      expect(bobRow.lastSignInAt).not.toBeNull();
      const neverSignedIn = all.find(
        (user) => user.email === 'pending-cli@example.test',
      ) as unknown as {
        lastSignInAt: string | null;
      };
      expect(neverSignedIn.lastSignInAt).toBeNull();

      const literal = (await harness.as(root).get('/v1/admin/users?q=under_score').expect(200))
        .body as { items: AdminUserBody[] };
      expect(literal.items.map((user) => user.email)).toEqual(['under_score@example.test']);

      const admins = (await harness.as(root).get('/v1/admin/users?instanceAdmin=true').expect(200))
        .body as { items: AdminUserBody[] };
      expect(admins.items.map((user) => user.email)).toEqual(['root@example.test']);

      const pending = (await harness.as(root).get('/v1/admin/users?status=pending').expect(200))
        .body as { items: AdminUserBody[] };
      expect(pending.items.every((user) => user.status === 'pending')).toBe(true);
      await harness.as(root).get('/v1/admin/users?status=gone').expect(400);
    });

    it('shows an account with its memberships and live session count', async () => {
      const detail = (await harness.as(root).get(`/v1/admin/users/${bobId}`).expect(200)).body as {
        memberships: { organizationId: string; role: string }[];
        activeSessions: number;
      };
      expect(detail.memberships).toEqual([
        expect.objectContaining({ organizationId: rootOrgId, role: 'owner' }),
      ]);
      expect(detail.activeSessions).toBeGreaterThanOrEqual(1);
    });
  });

  describe('granting and revoking the administrator flag', () => {
    it('lets administrators manage the flag but never drops the last active one', async () => {
      const { id: carolId, session: carol } = await person('carol@example.test');
      await harness.as(carol).get('/v1/admin/users').expect(403);

      const granted = (
        await harness.as(root).put(`/v1/admin/users/${carolId}/instance-admin`).expect(200)
      ).body as AdminUserBody;
      expect(granted.instanceAdmin).toBe(true);
      await harness.as(root).put(`/v1/admin/users/${carolId}/instance-admin`).expect(200);
      await harness.as(carol).get('/v1/admin/users').expect(200);

      // carol takes root's flag away; root loses access at once.
      await harness.as(carol).delete(`/v1/admin/users/${rootId}/instance-admin`).expect(200);
      await harness.as(root).get('/v1/admin/users').expect(403);
      await harness.as(root).put(`/v1/admin/users/${rootId}/instance-admin`).expect(403);

      // carol is now the only one and cannot remove herself.
      const last = await harness
        .as(carol)
        .delete(`/v1/admin/users/${carolId}/instance-admin`)
        .expect(409);
      expect(last.body).toMatchObject({ code: 'last_instance_admin' });

      await harness.as(carol).put(`/v1/admin/users/${rootId}/instance-admin`).expect(200);
      // With two, she may step down herself.
      await harness.as(carol).delete(`/v1/admin/users/${carolId}/instance-admin`).expect(200);
      await harness.as(carol).get('/v1/admin/users').expect(403);

      const pendingId = await userIdOf('pending-cli@example.test');
      const refused = await harness
        .as(root)
        .put(`/v1/admin/users/${pendingId}/instance-admin`)
        .expect(409);
      expect(refused.body).toMatchObject({ code: 'user_not_active' });

      expect(await auditActions(carolId)).toEqual([
        'user.instance_admin_revoked',
        'user.instance_admin_granted',
      ]);
      const rootEntries = (
        await harness.as(root).get(`/v1/admin/audit?resourceId=${rootId}`).expect(200)
      ).body as { items: { action: string; actorId: string }[] };
      expect(rootEntries.items.map((entry) => [entry.action, entry.actorId])).toEqual([
        ['user.instance_admin_granted', carolId],
        ['user.instance_admin_revoked', carolId],
      ]);
    });

    it('is also guarded by the database: no write may leave zero active administrators', async () => {
      await expect(
        harness.dataSource.query(`UPDATE users SET is_instance_admin = false`),
      ).rejects.toMatchObject({ code: '23514', constraint: 'CHK_users_last_instance_admin' });
      await expect(
        harness.dataSource.query(`UPDATE users SET status = 'disabled', disabled_at = now()
                                    WHERE is_instance_admin`),
      ).rejects.toMatchObject({ code: '23514' });
      const admins = await harness.dataSource.query<unknown[]>(
        `SELECT 1 FROM users WHERE is_instance_admin AND status = 'active'`,
      );
      expect(admins).toHaveLength(1);
    });
  });

  describe('disabling accounts', () => {
    it('refuses to disable oneself; a disabled administrator no longer counts', async () => {
      const self = await harness.as(root).post(`/v1/admin/users/${rootId}/disable`).expect(403);
      expect(self.body).toMatchObject({ code: 'cannot_disable_self' });

      const { id: helperId, session: helper } = await person('helper@example.test');
      await harness.as(root).put(`/v1/admin/users/${helperId}/instance-admin`).expect(200);
      // Disabling a second administrator is fine while root stays.
      await harness.as(root).post(`/v1/admin/users/${helperId}/disable`).expect(200);
      await harness.as(helper).get('/v1/admin/users').expect(401);
      // The disabled administrator does not count: root is the last active one.
      const adminsLeft = await harness.dataSource.query<unknown[]>(
        `SELECT 1 FROM users WHERE is_instance_admin AND status = 'active'`,
      );
      expect(adminsLeft).toHaveLength(1);
      await harness.as(root).delete(`/v1/admin/users/${helperId}/instance-admin`).expect(200);
    });

    it('refuses while the account is the only active owner, listing the organizations', async () => {
      const { id: aliceId, session: alice } = await person('alice@example.test');
      const solo = await createOrganization(alice, 'alice-solo');
      const shared = await createOrganization(alice, 'alice-shared');
      const { session: dave } = await person('dave@example.test');
      await harness
        .as(alice)
        .post(`/v1/organizations/${shared}/members`, { email: 'dave@example.test', role: 'owner' })
        .expect(201);

      const refused = await harness.as(root).post(`/v1/admin/users/${aliceId}/disable`).expect(409);
      expect(refused.body).toMatchObject({
        code: 'sole_owner',
        details: { organizations: [{ id: solo, slug: 'alice-solo', name: 'alice-solo' }] },
      });
      // Nothing changed.
      await harness.as(alice).get('/v1/me').expect(200);

      await harness
        .as(alice)
        .post(`/v1/organizations/${solo}/members`, { email: 'dave@example.test', role: 'owner' })
        .expect(201);
      await harness.as(root).post(`/v1/admin/users/${aliceId}/disable`).expect(200);

      // A disabled co-owner does not count as an owner: dave is now the only active one.
      const lastOwner = await harness
        .as(root)
        .post(`/v1/admin/users/${await userIdOf('dave@example.test')}/disable`)
        .expect(409);
      expect(lastOwner.body).toMatchObject({ code: 'sole_owner' });
      expect(
        (lastOwner.body as { details: { organizations: { id: string }[] } }).details.organizations
          .map((organization) => organization.id)
          .sort(),
      ).toEqual([solo, shared].sort());

      // Memberships stay; the organization sees the member as disabled.
      const members = (await harness.as(dave).get(`/v1/organizations/${solo}/members`).expect(200))
        .body as { items: { userId: string; status: string; role: string }[] };
      expect(members.items).toContainEqual(
        expect.objectContaining({ userId: aliceId, status: 'disabled', role: 'owner' }),
      );
    });

    it('stops counting a deleted organization, whose history moves to the instance audit log', async () => {
      const { id: oscarId, session: oscar } = await person('oscar@example.test');
      const orgId = await createOrganization(oscar, 'oscar-solo');
      const refused = await harness.as(root).post(`/v1/admin/users/${oscarId}/disable`).expect(409);
      expect(refused.body).toMatchObject({ code: 'sole_owner' });

      // While the organization exists its history stays with it.
      const before = (await harness.as(root).get(`/v1/admin/audit?resourceId=${orgId}`).expect(200))
        .body as { items: unknown[] };
      expect(before.items).toEqual([]);

      await harness.as(oscar).delete(`/v1/organizations/${orgId}?confirm=oscar-solo`).expect(200);
      await harness.as(root).post(`/v1/admin/users/${oscarId}/disable`).expect(200);
      const detail = (await harness.as(root).get(`/v1/admin/users/${oscarId}`).expect(200))
        .body as { memberships: unknown[] };
      expect(detail.memberships).toEqual([]);

      const after = (await harness.as(root).get(`/v1/admin/audit?resourceId=${orgId}`).expect(200))
        .body as { items: { action: string; organizationId: string | null }[] };
      expect(after.items.map((entry) => [entry.action, entry.organizationId])).toEqual([
        ['organization.deleted', orgId],
        ['organization.created', orgId],
      ]);
      const own = (await harness.as(root).get(`/v1/admin/audit?resourceId=${oscarId}`).expect(200))
        .body as { items: { action: string; organizationId: string | null }[] };
      expect(own.items).toEqual([
        expect.objectContaining({ action: 'user.disabled', organizationId: null }),
      ]);
    });

    it('revokes every session and refresh token, blocks sign-in and keeps history', async () => {
      const { id: erinId, session: first } = await person('erin@example.test');
      const second = await harness.login('erin@example.test');
      await harness
        .as(root)
        .post(`/v1/organizations/${rootOrgId}/members`, {
          email: 'erin@example.test',
          role: 'viewer',
        })
        .expect(201);

      const disabled = (
        await harness.as(root).post(`/v1/admin/users/${erinId}/disable`).expect(200)
      ).body as { user: AdminUserBody; revokedSessions: number };
      expect(disabled.revokedSessions).toBe(2);
      expect(disabled.user).toMatchObject({ status: 'disabled', instanceAdmin: false });
      expect(disabled.user.disabledAt).not.toBeNull();

      for (const session of [first, second]) {
        await harness.as(session).get('/v1/me').expect(401);
        await refresh(session).expect(401);
      }
      const blocked = await login('erin@example.test').expect(403);
      expect(blocked.body).toMatchObject({ code: 'account_disabled' });
      // Without the right password the answer reveals nothing about the account.
      const wrong = await login('erin@example.test', 'not the password at all').expect(401);
      expect(wrong.body).toMatchObject({ code: 'invalid_credentials' });

      // Disabling again is a no-op.
      const again = (await harness.as(root).post(`/v1/admin/users/${erinId}/disable`).expect(200))
        .body as { revokedSessions: number };
      expect(again.revokedSessions).toBe(0);
      expect(await auditActions(erinId)).toEqual(['user.disabled']);

      // A disabled account cannot be handed a reset token or made an administrator.
      const reset = await harness
        .as(root)
        .post(`/v1/admin/users/${erinId}/password-reset`)
        .expect(409);
      expect(reset.body).toMatchObject({ code: 'user_not_active' });
      await harness.as(root).put(`/v1/admin/users/${erinId}/instance-admin`).expect(409);

      // Enabling restores sign-in, not the revoked sessions.
      const enabled = (await harness.as(root).post(`/v1/admin/users/${erinId}/enable`).expect(200))
        .body as AdminUserBody;
      expect(enabled).toMatchObject({ status: 'active', disabledAt: null });
      await harness.as(first).get('/v1/me').expect(401);
      await login('erin@example.test').expect(200);
      await harness.as(root).post(`/v1/admin/users/${erinId}/enable`).expect(200);
      expect(await auditActions(erinId)).toEqual(['user.enabled', 'user.disabled']);
    });

    it('erases pending activation and reset tokens, and enabling a never-activated account leaves it pending', async () => {
      const added = (
        await harness
          .as(root)
          .post(`/v1/organizations/${rootOrgId}/members`, {
            email: 'invitee@example.test',
            role: 'viewer',
          })
          .expect(201)
      ).body as { member: { userId: string }; activationToken: string };
      const inviteeId = added.member.userId;
      await harness.as(root).post(`/v1/admin/users/${inviteeId}/disable`).expect(200);
      await request(harness.server)
        .post('/v1/auth/activate')
        .send({ activationToken: added.activationToken, password: NEW_PASSWORD })
        .expect(401);
      const enabled = (
        await harness.as(root).post(`/v1/admin/users/${inviteeId}/enable`).expect(200)
      ).body as AdminUserBody;
      expect(enabled.status).toBe('pending');
      // The old token stays dead; an organization admin issues a new one.
      await request(harness.server)
        .post('/v1/auth/activate')
        .send({ activationToken: added.activationToken, password: NEW_PASSWORD })
        .expect(401);
      const reissued = (
        await harness
          .as(root)
          .post(`/v1/organizations/${rootOrgId}/members/${inviteeId}/activation-token`)
          .expect(201)
      ).body as { activationToken: string };
      await request(harness.server)
        .post('/v1/auth/activate')
        .send({ activationToken: reissued.activationToken, password: NEW_PASSWORD })
        .expect(204);

      const { id: frankId } = await person('frank@example.test');
      const issued = (
        await harness.as(root).post(`/v1/admin/users/${frankId}/password-reset`).expect(201)
      ).body as { resetToken: string };
      await harness.as(root).post(`/v1/admin/users/${frankId}/disable`).expect(200);
      await harness.as(root).post(`/v1/admin/users/${frankId}/enable`).expect(200);
      await request(harness.server)
        .post('/v1/auth/password-reset/complete')
        .send({ resetToken: issued.resetToken, password: NEW_PASSWORD })
        .expect(401);
    });
  });

  describe('password reset issued by an administrator', () => {
    it('returns a one-time token once, stores only its hash and signs everyone out when used', async () => {
      const other = await harness.login('bob@example.test');
      const issued = (
        await harness.as(root).post(`/v1/admin/users/${bobId}/password-reset`).expect(201)
      ).body as { resetToken: string; resetUrl: string; expiresAt: string };
      expect(issued.resetUrl).toBe(
        `${PUBLIC_URL}/reset-password#token=${encodeURIComponent(issued.resetToken)}`,
      );
      expect(new Date(issued.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(3_600_000);

      const [row] = await harness.dataSource.query<{ password_reset_token_hash: string }[]>(
        `SELECT password_reset_token_hash FROM users WHERE id = $1`,
        [bobId],
      );
      expect(row?.password_reset_token_hash).toBe(sha256(issued.resetToken));
      const audit = await harness.dataSource.query<{ details: unknown }[]>(
        `SELECT details FROM audit_logs WHERE resource_id = $1`,
        [bobId],
      );
      expect(JSON.stringify(audit)).not.toContain(issued.resetToken);
      expect(await auditActions(bobId)).toEqual(['user.password_reset_issued']);

      // Issuing alone signs nobody out.
      await harness.as(bob).get('/v1/me').expect(200);
      await request(harness.server)
        .post('/v1/auth/password-reset/complete')
        .send({ resetToken: issued.resetToken, password: NEW_PASSWORD })
        .expect(204);
      for (const session of [bob, other]) {
        await harness.as(session).get('/v1/me').expect(401);
        await refresh(session).expect(401);
      }
      await request(harness.server)
        .post('/v1/auth/password-reset/complete')
        .send({ resetToken: issued.resetToken, password: 'yet another long passphrase' })
        .expect(401);
      await login('bob@example.test').expect(401);
      bob = await harness.login('bob@example.test', NEW_PASSWORD);
    });

    it('replaces an earlier token and expires after an hour', async () => {
      const first = (
        await harness.as(root).post(`/v1/admin/users/${bobId}/password-reset`).expect(201)
      ).body as { resetToken: string };
      const second = (
        await harness.as(root).post(`/v1/admin/users/${bobId}/password-reset`).expect(201)
      ).body as { resetToken: string };
      await request(harness.server)
        .post('/v1/auth/password-reset/complete')
        .send({ resetToken: first.resetToken, password: PASSWORD })
        .expect(401);
      harness.clock.advance(3_600_000 + 1_000);
      try {
        await request(harness.server)
          .post('/v1/auth/password-reset/complete')
          .send({ resetToken: second.resetToken, password: PASSWORD })
          .expect(401);
      } finally {
        harness.clock.reset();
      }
      await harness.as(bob).get('/v1/me').expect(200);
    });

    it('is refused for pending accounts', async () => {
      const pendingId = await userIdOf('pending-cli@example.test');
      const refused = await harness
        .as(root)
        .post(`/v1/admin/users/${pendingId}/password-reset`)
        .expect(409);
      expect(refused.body).toMatchObject({ code: 'user_not_active' });
    });
  });

  describe('own sessions', () => {
    let gail: Session;
    let gailOther: Session;
    let gailId: string;

    beforeAll(async () => {
      ({ id: gailId, session: gail } = await person('gail@example.test'));
      gailOther = await harness.login('gail@example.test');
    });

    it('lists only the caller’s live sessions, marking the current one', async () => {
      const { session: henry } = await person('henry@example.test');
      const mine = await sessionsOf(gail);
      expect(mine).toHaveLength(2);
      expect(mine.filter((session) => session.current)).toHaveLength(1);
      for (const session of mine) {
        expect(Object.keys(session).sort()).toEqual(
          ['createdAt', 'current', 'expiresAt', 'id', 'lastUsedAt', 'userAgent'].sort(),
        );
      }
      const henrys = await sessionsOf(henry);
      expect(henrys).toHaveLength(1);
      expect(henrys.map((session) => session.id)).not.toContain(mine[0]?.id);

      // A refreshed session moves its last-used time; the list follows the
      // access token of the request, so the current flag moves with it.
      const rotated = (await refresh(gailOther).expect(200)).body as Session;
      gailOther = rotated;
      const fromOther = await sessionsOf(gailOther);
      const currentOther = fromOther.find((session) => session.current);
      const currentFirst = mine.find((session) => session.current);
      expect(currentOther?.id).not.toBe(currentFirst?.id);
    });

    it('keeps the sign-in User-Agent for a device label, cleaned and bounded, and no IP', async () => {
      // Its own account: the login rate limit is per account.
      await harness.createUser('kate@example.test');
      const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36';
      const signedIn = (
        await request(harness.server)
          .post('/v1/auth/login')
          .set('User-Agent', chrome)
          .send({ email: 'kate@example.test', password: PASSWORD })
          .expect(200)
      ).body as Session;
      const listed = await sessionsOf(signedIn);
      expect(listed.find((session) => session.current)?.userAgent).toBe(chrome);

      const long = (
        await request(harness.server)
          .post('/v1/auth/login')
          .set('User-Agent', `x${'y'.repeat(600)}\tz`)
          .send({ email: 'kate@example.test', password: PASSWORD })
          .expect(200)
      ).body as Session;
      const stored = (await sessionsOf(long)).find((session) => session.current)?.userAgent ?? '';
      expect(stored).toHaveLength(512);
      expect(stored).not.toMatch(/[\t\n]/);
      const columns = await harness.dataSource.query<{ column_name: string }[]>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'auth_sessions'`,
      );
      expect(columns.map((column) => column.column_name)).not.toContain('ip');
      for (const session of [signedIn, long]) {
        await harness
          .as(session)
          .post('/v1/auth/logout', { refreshToken: session.refreshToken })
          .expect(204);
      }
    });

    it('revokes one own session by id and nobody else’s', async () => {
      const { session: ivan } = await person('ivan@example.test');
      const ivanSession = (await sessionsOf(ivan))[0]?.id ?? '';
      // Someone else's session id looks unknown and stays live.
      await harness.as(gail).delete(`/v1/me/sessions/${ivanSession}`).expect(404);
      await harness.as(ivan).get('/v1/me').expect(200);
      await harness.as(gail).delete('/v1/me/sessions/not-a-uuid').expect(400);
      await harness.as(gail).delete(`/v1/me/sessions/${randomUUID()}`).expect(404);

      const other = (await sessionsOf(gail)).find((session) => !session.current);
      expect(other).toBeDefined();
      await harness
        .as(gail)
        .delete(`/v1/me/sessions/${other?.id ?? ''}`)
        .expect(204);
      await harness.as(gailOther).get('/v1/me').expect(401);
      await refresh(gailOther).expect(401);
      await harness
        .as(gail)
        .delete(`/v1/me/sessions/${other?.id ?? ''}`)
        .expect(404);
      expect(await sessionsOf(gail)).toHaveLength(1);

      // Revoking the current session signs this client out.
      const current = (await sessionsOf(gail))[0]?.id ?? '';
      await harness.as(gail).delete(`/v1/me/sessions/${current}`).expect(204);
      await harness.as(gail).get('/v1/me').expect(401);
      gail = await harness.login('gail@example.test');
      expect(gailId).not.toBe('');
    });

    it('omits expired sessions and refuses non-user credentials', async () => {
      harness.clock.advance(86_400_000 + 1_000);
      try {
        const fresh = await harness.login('gail@example.test');
        expect((await sessionsOf(fresh)).map((session) => session.current)).toEqual([true]);
      } finally {
        harness.clock.reset();
      }
      await request(harness.server).get('/v1/me/sessions').expect(401);
      await request(harness.server).delete(`/v1/me/sessions/${randomUUID()}`).expect(401);
    });
  });
});

describeIntegration('Administrator password reset without PUBLIC_URL', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await startHarness(testConfig({ PUBLIC_URL: undefined }));
  }, 60_000);

  afterAll(async () => {
    await harness?.close();
  });

  it('returns the token alone for the dashboard to build the link', async () => {
    const id = await harness.createUser('solo@example.test');
    await grantInstanceAdmin(harness.dataSource, 'solo@example.test');
    const session = await harness.login('solo@example.test');
    const issued = (
      await harness.as(session).post(`/v1/admin/users/${id}/password-reset`).expect(201)
    ).body as { resetToken: string; resetUrl: string | null };
    expect(issued.resetUrl).toBeNull();
    expect(issued.resetToken.length).toBeGreaterThan(20);
  });
});

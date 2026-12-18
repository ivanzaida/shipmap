import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type {
  ChannelHead,
  ChannelHeadStatus,
  HeadDraft,
  HeadEnvelope,
  Page,
  PageQuery,
  PutChannelHeadRequest,
} from '@shipmap/contracts';
import {
  ApplicationEntity,
  ChannelEntity,
  ChannelHeadEntity,
  ChannelReleaseEntity,
  ReleaseEntity,
  SigningKeyEntity,
} from '@shipmap/database';
import {
  decodePublicKey,
  headFreshness,
  parseHeadV1,
  permittedHeadReleases,
  verifyHeadSubmission,
  verifyManifestSignature,
  type HeadRelease,
  type HeadReleaseFacts,
  type RegisteredHeadKey,
} from '@shipmap/domain';
import { In, type DataSource, type EntityManager } from 'typeorm';
import { AccessService, type ApplicationAccess } from '../access/access.service';
import { auditActor } from '../audit/actor';
import { AuditService } from '../audit/audit.service';
import type { Caller } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { uniqueViolation } from '../common/db-errors';
import { decodeCursor, toPage } from '../common/pagination';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';

const MESSAGES: Record<string, string> = {
  invalid_head: 'The head is not a canonical shipmap.head.v1 document (ADR 0021)',
  unknown_signing_key: 'A signature names a key that is not registered for the application',
  wrong_key_purpose: 'Heads are signed by freshness keys only, never by release keys',
  signing_key_revoked: 'A signing key of the head has been revoked',
  signature_invalid: 'A signature does not verify over the head bytes',
  head_mismatch: 'The head names another application or channel',
  head_sequence_not_newer: 'The sequence must be higher than the stored head',
  issued_in_future: 'issuedAt is more than 5 minutes in the future',
  head_expired: 'The head has already expired',
  release_not_permitted: 'A listed release may not be offered in this channel',
};

/** Release state per release ID, as a channel head check needs it. */
async function releaseFacts(
  manager: EntityManager,
  applicationId: string,
  channelId: string,
  releaseIds: readonly string[],
  lock: boolean,
): Promise<Map<string, HeadReleaseFacts>> {
  if (releaseIds.length === 0) {
    return new Map();
  }
  const query = manager
    .getRepository(ReleaseEntity)
    .createQueryBuilder('r')
    .where('r.application_id = :applicationId AND r.id IN (:...ids)', {
      applicationId,
      ids: releaseIds,
    })
    .orderBy('r.id');
  if (lock) {
    // Lock order channel → release: a concurrent revoke waits or is seen.
    query.setLock('pessimistic_read');
  }
  const [releases, entries] = await Promise.all([
    query.getMany(),
    manager.findBy(ChannelReleaseEntity, { channelId, releaseId: In([...releaseIds]) }),
  ]);
  const entryOf = new Map(entries.map((entry) => [entry.releaseId, entry]));
  return new Map(
    releases.map((release) => {
      const entry = entryOf.get(release.id);
      return [
        release.id,
        {
          releaseId: release.id,
          version: release.version,
          status: release.status,
          manifestDigest: release.manifestDigest,
          inChannel: entry !== undefined,
          withdrawn: entry?.withdrawnAt !== null && entry?.withdrawnAt !== undefined,
        },
      ];
    }),
  );
}

/**
 * The releases the server would permit in a channel's head now: published,
 * promoted to the channel and not withdrawn, newest 32 (ADR 0021).
 */
export async function permittedReleases(
  manager: EntityManager,
  channelId: string,
): Promise<HeadRelease[]> {
  const rows = await manager
    .getRepository(ReleaseEntity)
    .createQueryBuilder('r')
    .innerJoin(ChannelReleaseEntity, 'cr', 'cr.release_id = r.id')
    .where('cr.channel_id = :channelId', { channelId })
    .andWhere('cr.withdrawn_at IS NULL')
    .andWhere("r.status = 'published'")
    .getMany();
  return permittedHeadReleases(
    rows
      .filter((release) => release.manifestDigest !== null)
      .map((release) => ({
        releaseId: release.id,
        version: release.version,
        manifestSha256: release.manifestDigest ?? '',
        permitted: true,
      })),
  );
}

/**
 * The highest sequence ever accepted for this application and channel name.
 * It survives deleting and recreating the channel, so an older genuine head
 * cannot be stored again under the same slug; only the audited reset lowers it.
 */
async function highWater(
  manager: EntityManager,
  applicationId: string,
  slug: string,
): Promise<number | null> {
  const rows = await manager.query<{ high_water: string }[]>(
    `SELECT high_water FROM channel_head_sequences
      WHERE application_id = $1 AND channel_slug = $2
      FOR UPDATE`,
    [applicationId, slug],
  );
  const value = rows[0] ? Number(rows[0].high_water) : null;
  return value === null || value === 0 ? null : value;
}

/** The channel's current head: the highest sequence stored. */
export function currentHead(
  manager: EntityManager,
  channelId: string,
): Promise<ChannelHeadEntity | null> {
  return manager.findOne(ChannelHeadEntity, {
    where: { channelId },
    order: { sequence: 'DESC' },
  });
}

/** The exact stored envelope, as clients receive it. */
export function headEnvelope(head: ChannelHeadEntity): HeadEnvelope {
  return {
    document: head.document.toString('base64url'),
    signatures: head.signatures.map(({ keyId, signature }) => ({ keyId, signature })),
  };
}

function toChannelHead(head: ChannelHeadEntity, now: Date): ChannelHead {
  const parsed = parseHeadV1(head.document);
  if (!parsed.ok) {
    throw new Error(`Stored channel head ${head.id} no longer parses`);
  }
  return {
    id: head.id,
    applicationId: head.applicationId,
    channelId: head.channelId,
    channel: head.channelSlug,
    sequence: head.sequence,
    issuedAt: head.issuedAt.toISOString(),
    expiresAt: head.expiresAt.toISOString(),
    documentSha256: head.documentSha256,
    keyIds: head.signatures.map((signature) => signature.keyId),
    releases: parsed.head.releases,
    freshness: headFreshness(head.expiresAt, now),
    createdAt: head.createdAt.toISOString(),
    envelope: headEnvelope(head),
  };
}

const sameSet = (a: readonly HeadRelease[], b: readonly HeadRelease[]): boolean => {
  const key = (release: HeadRelease) =>
    `${release.releaseId}:${release.version}:${release.manifestSha256}`;
  const left = new Set(a.map(key));
  return left.size === b.length && b.every((release) => left.has(key(release)));
};

/**
 * Signed channel heads (ADR 0021). Shipmap verifies and stores heads the
 * publisher's freshness keys signed; it never signs. Routes address the
 * channel by its slug, the name the signed document carries.
 */
@Injectable()
export class ChannelHeadsService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  private async channelOf(
    caller: Caller,
    applicationId: string,
    slug: string,
    permission: 'releases.read' | 'releases.publish',
    manager: EntityManager = this.dataSource.manager,
  ): Promise<ApplicationAccess & { channel: ChannelEntity }> {
    const access = await this.access.requireApplication(
      caller.principal,
      applicationId,
      permission,
      manager,
    );
    const channel = await manager.findOneBy(ChannelEntity, {
      applicationId: access.application.id,
      slug,
    });
    if (!channel) {
      throw ApiError.notFound('Channel');
    }
    return { ...access, channel };
  }

  async status(caller: Caller, applicationId: string, slug: string): Promise<ChannelHeadStatus> {
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const { application, channel } = await this.channelOf(
        caller,
        applicationId,
        slug,
        'releases.read',
        manager,
      );
      const [head, permitted] = await Promise.all([
        currentHead(manager, channel.id),
        permittedReleases(manager, channel.id),
      ]);
      const view = head ? toChannelHead(head, this.clock.now()) : null;
      return {
        applicationId: application.id,
        channelId: channel.id,
        channel: channel.slug,
        freshnessMode: application.freshnessMode,
        head: view,
        permittedReleases: permitted,
        inSync: view !== null && sameSet(view.releases, permitted),
      };
    });
  }

  /** Accepted heads of the channel, newest first. */
  async history(
    caller: Caller,
    applicationId: string,
    slug: string,
    query: PageQuery,
  ): Promise<Page<ChannelHead>> {
    const { channel } = await this.channelOf(caller, applicationId, slug, 'releases.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(ChannelHeadEntity)
      .createQueryBuilder('h')
      .where('h.channel_id = :channelId', { channelId: channel.id })
      .orderBy('h.created_at', 'DESC')
      .addOrderBy('h.id', 'DESC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(h.created_at, h.id) < (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    const now = this.clock.now();
    return toPage(await builder.getMany(), query.limit, (head) => toChannelHead(head, now));
  }

  /**
   * An unsigned template of the current permitted set with the next
   * sequence. Tooling must not trust it (the CLI re-verifies every manifest
   * and derives the sequence from the previous signed head).
   */
  async draft(caller: Caller, applicationId: string, slug: string): Promise<HeadDraft> {
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const { application, channel } = await this.channelOf(
        caller,
        applicationId,
        slug,
        'releases.publish',
        manager,
      );
      const [head, permitted] = await Promise.all([
        currentHead(manager, channel.id),
        permittedReleases(manager, channel.id),
      ]);
      let previous: HeadDraft['previous'] = null;
      if (head) {
        const parsed = parseHeadV1(head.document);
        if (!parsed.ok) {
          throw new Error(`Stored channel head ${head.id} no longer parses`);
        }
        const facts = await releaseFacts(
          manager,
          application.id,
          channel.id,
          parsed.head.releases.map((release) => release.releaseId),
          false,
        );
        previous = {
          sequence: head.sequence,
          expiresAt: head.expiresAt.toISOString(),
          releases: parsed.head.releases.map((release) => {
            const current = facts.get(release.releaseId);
            return {
              ...release,
              status: current?.status ?? null,
              permitted:
                current !== undefined &&
                current.status === 'published' &&
                current.inChannel &&
                !current.withdrawn &&
                current.manifestDigest === release.manifestSha256,
            };
          }),
        };
      }
      return {
        applicationId: application.id,
        channel: channel.slug,
        sequence: (head?.sequence ?? 0) + 1,
        releases: permitted,
        previous,
      };
    });
  }

  /** See `resetChannelHeadSequence`. */
  async resetSequence(
    caller: Caller,
    applicationId: string,
    slug: string,
    confirm: string,
  ): Promise<ChannelHeadStatus> {
    if (confirm !== slug) {
      throw ApiError.unprocessable(
        'confirmation_mismatch',
        'Pass the channel slug as `confirm` to reset its head sequence',
      );
    }
    await this.dataSource.transaction(async (manager) => {
      const access = await this.access.requireApplication(
        caller.principal,
        applicationId,
        'applications.manage',
        manager,
      );
      const channel = await manager.findOneBy(ChannelEntity, {
        applicationId: access.application.id,
        slug,
      });
      if (!channel) {
        throw ApiError.notFound('Channel');
      }
      const result = await resetChannelHeadSequence(manager, access.application, channel);
      await this.audit.record(manager, {
        organizationId: access.application.organizationId,
        applicationId: access.application.id,
        actor: auditActor(caller.principal),
        action: 'channel_head.sequence_reset',
        resourceType: 'channel',
        resourceId: channel.id,
        requestId: caller.requestId,
        details: { channel: channel.slug, ...result },
      });
    });
    return this.status(caller, applicationId, slug);
  }

  /**
   * Stores a signed head after every check of ADR 0021, in one transaction
   * under the channel lock (lock order channel → release → rollout).
   */
  async put(
    caller: Caller,
    applicationId: string,
    slug: string,
    input: PutChannelHeadRequest,
  ): Promise<ChannelHead> {
    const document = Buffer.from(input.document, 'base64url');
    if (document.toString('base64url') !== input.document) {
      throw ApiError.validation([{ path: 'document', message: 'must be unpadded base64url' }]);
    }
    const now = this.clock.now();
    try {
      return await this.dataSource.transaction(async (manager) => {
        const { application, channel } = await this.channelOf(
          caller,
          applicationId,
          slug,
          'releases.publish',
          manager,
        );
        await manager
          .getRepository(ChannelEntity)
          .createQueryBuilder('c')
          .setLock('pessimistic_write')
          .where('c.id = :id', { id: channel.id })
          .getOne();
        const [stored, mark, keys] = await Promise.all([
          currentHead(manager, channel.id),
          highWater(manager, application.id, channel.slug),
          manager.findBy(SigningKeyEntity, {
            applicationId: application.id,
            keyId: In(input.signatures.map((signature) => signature.keyId)),
          }),
        ]);
        const registered: RegisteredHeadKey[] = keys.flatMap((key) => {
          const publicKey = decodePublicKey(key.publicKey);
          return publicKey
            ? [{ keyId: key.keyId, publicKey, purpose: key.purpose, status: key.status }]
            : [];
        });
        const listed = parseHeadV1(document);
        const facts = await releaseFacts(
          manager,
          application.id,
          channel.id,
          listed.ok ? listed.head.releases.map((release) => release.releaseId) : [],
          true,
        );
        const result = verifyHeadSubmission(
          document,
          input.signatures,
          registered,
          {
            applicationId: application.id,
            channel: channel.slug,
            storedSequence:
              stored === null && mark === null ? null : Math.max(stored?.sequence ?? 0, mark ?? 0),
            releases: facts,
            now,
          },
          verifyManifestSignature,
        );
        if (!result.ok) {
          const details = {
            ...(result.detail ? { detail: result.detail } : {}),
            ...(result.problems ? { problems: result.problems } : {}),
          };
          if (result.code === 'head_sequence_not_newer') {
            throw new ApiError(
              HttpStatus.CONFLICT,
              result.code,
              MESSAGES[result.code] ?? result.code,
              details,
            );
          }
          throw ApiError.unprocessable(result.code, MESSAGES[result.code] ?? result.code, details);
        }
        const head = await manager.save(
          manager.create(ChannelHeadEntity, {
            organizationId: application.organizationId,
            applicationId: application.id,
            channelId: channel.id,
            channelSlug: channel.slug,
            sequence: result.head.sequence,
            document,
            documentSha256: result.digest,
            signatures: input.signatures.map(({ keyId, signature }) => ({ keyId, signature })),
            releaseIds: result.head.releases.map((release) => release.releaseId),
            issuedAt: new Date(result.head.issuedAt),
            expiresAt: new Date(result.head.expiresAt),
            createdByType: caller.principal.kind === 'user' ? 'user' : 'api_key',
            createdById:
              caller.principal.kind === 'user'
                ? caller.principal.userId
                : caller.principal.apiKeyId,
            expiryAlertStage: 0,
          }),
        );
        await manager.query(
          `INSERT INTO channel_head_sequences (application_id, channel_slug, high_water, updated_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT ON CONSTRAINT "PK_channel_head_sequences"
             DO UPDATE SET high_water = GREATEST(channel_head_sequences.high_water, EXCLUDED.high_water),
                           updated_at = now()`,
          [application.id, channel.slug, head.sequence],
        );
        await this.audit.record(manager, {
          organizationId: application.organizationId,
          applicationId: application.id,
          actor: auditActor(caller.principal),
          action: 'channel_head.published',
          resourceType: 'channel_head',
          resourceId: head.id,
          requestId: caller.requestId,
          details: {
            channelId: channel.id,
            channel: channel.slug,
            sequence: head.sequence,
            issuedAt: result.head.issuedAt,
            expiresAt: result.head.expiresAt,
            keyIds: result.keyIds,
            releaseCount: result.head.releases.length,
            documentSha256: result.digest,
          },
        });
        return toChannelHead(head, now);
      });
    } catch (error) {
      if (uniqueViolation(error) === 'UQ_channel_heads_channel_sequence') {
        throw new ApiError(
          HttpStatus.CONFLICT,
          'head_sequence_not_newer',
          MESSAGES.head_sequence_not_newer ?? '',
        );
      }
      throw error;
    }
  }
}

/**
 * Recovery after a jammed sequence (for example a head signed at the highest
 * sequence) or a lost freshness key: removes the channel's stored heads and
 * sets its sequence back to zero, so the next head may use any sequence.
 * Owners and admins only, the slug echoed as `confirm`, audited. Clients keep
 * their own floor until they pin a new freshness key (ADR 0021); until a new
 * head is stored, `enforce` offers nothing in the channel.
 */
export async function resetChannelHeadSequence(
  manager: EntityManager,
  application: ApplicationEntity,
  channel: ChannelEntity,
): Promise<{ previousSequence: number; removedHeads: number }> {
  await manager
    .getRepository(ChannelEntity)
    .createQueryBuilder('c')
    .setLock('pessimistic_write')
    .where('c.id = :id', { id: channel.id })
    .getOne();
  const [stored, mark] = await Promise.all([
    currentHead(manager, channel.id),
    highWater(manager, application.id, channel.slug),
  ]);
  const removed = await manager.delete(ChannelHeadEntity, { channelId: channel.id });
  await manager.query(
    `UPDATE channel_head_sequences SET high_water = 0, updated_at = now()
      WHERE application_id = $1 AND channel_slug = $2`,
    [application.id, channel.slug],
  );
  return {
    previousSequence: Math.max(stored?.sequence ?? 0, mark ?? 0),
    removedHeads: removed.affected ?? 0,
  };
}

/** The application's server-side freshness mode and, unless `off`, the channel's current head. */
export async function headForSelection(
  manager: EntityManager,
  installation: { applicationId: string; channelId: string },
): Promise<{
  mode: ApplicationEntity['freshnessMode'];
  head: ChannelHeadEntity | null;
}> {
  const [application, head] = await Promise.all([
    manager.findOneByOrFail(ApplicationEntity, { id: installation.applicationId }),
    currentHead(manager, installation.channelId),
  ]);
  return { mode: application.freshnessMode, head };
}

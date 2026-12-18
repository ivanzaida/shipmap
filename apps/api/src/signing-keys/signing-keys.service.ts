import { Inject, Injectable } from '@nestjs/common';
import type { CreateSigningKeyRequest, Page, PageQuery, SigningKey } from '@shipmap/contracts';
import { SigningKeyEntity } from '@shipmap/database';
import { decodePublicKey, signingKeyId } from '@shipmap/domain';
import { IsNull, Not, type DataSource } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import { ApiError } from '../common/api-error';
import { uniqueViolation } from '../common/db-errors';
import { toSigningKey } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';

/**
 * Registers publisher-owned Ed25519 public keys (ADR 0004/0009). Private keys
 * never reach the server; only owners/admins manage which keys may publish.
 * A key's purpose is fixed at registration: `release` keys sign manifests,
 * `freshness` keys sign channel heads (ADR 0021).
 */
@Injectable()
export class SigningKeysService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async list(actor: Actor, applicationId: string, query: PageQuery): Promise<Page<SigningKey>> {
    await this.access.requireApplication(actor.principal, applicationId, 'applications.read');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(SigningKeyEntity)
      .createQueryBuilder('k')
      .where('k.application_id = :applicationId', { applicationId })
      .orderBy('k.created_at', 'ASC')
      .addOrderBy('k.id', 'ASC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(k.created_at, k.id) > (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    return toPage(await builder.getMany(), query.limit, toSigningKey);
  }

  async create(
    actor: Actor,
    applicationId: string,
    input: CreateSigningKeyRequest,
  ): Promise<SigningKey> {
    const raw = decodePublicKey(input.publicKey);
    if (!raw) {
      throw ApiError.validation([
        { path: 'publicKey', message: 'must be a raw 32-byte Ed25519 key in base64url' },
      ]);
    }
    try {
      return await this.dataSource.transaction(async (manager) => {
        const { application } = await this.access.requireApplication(
          actor.principal,
          applicationId,
          'applications.manage',
          manager,
        );
        const key = await manager.save(
          manager.create(SigningKeyEntity, {
            applicationId: application.id,
            keyId: signingKeyId(raw),
            name: input.name,
            publicKey: input.publicKey,
            status: 'active',
            purpose: input.purpose,
            createdByUserId: actor.principal.userId,
            revokedAt: null,
          }),
        );
        await this.audit.record(manager, {
          organizationId: application.organizationId,
          applicationId: application.id,
          actor: { type: 'user', id: actor.principal.userId },
          action: 'signing_key.registered',
          resourceType: 'signing_key',
          resourceId: key.id,
          requestId: actor.requestId,
          details: {
            applicationId: application.id,
            keyId: key.keyId,
            name: key.name,
            purpose: key.purpose,
          },
        });
        return toSigningKey(key);
      });
    } catch (error) {
      if (uniqueViolation(error) === 'UQ_signing_keys_application_key_id') {
        throw ApiError.conflict(
          'signing_key_exists',
          'This public key is already registered for the application',
        );
      }
      throw error;
    }
  }

  /**
   * Revoked keys can no longer publish. Releases already signed by the key
   * stay published; revoke those releases explicitly if the key leaked.
   */
  async revoke(actor: Actor, signingKeyId: string): Promise<SigningKey> {
    const { signingKey, application } = await this.access.requireSigningKey(
      actor.principal,
      signingKeyId,
      'applications.manage',
    );
    if (signingKey.status === 'revoked') {
      return toSigningKey(signingKey);
    }
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        SigningKeyEntity,
        { id: signingKey.id, revokedAt: IsNull(), status: Not('revoked') },
        { status: 'revoked', revokedAt: now },
      );
      const current = await manager.findOneByOrFail(SigningKeyEntity, { id: signingKey.id });
      if (result.affected === 1) {
        await this.audit.record(manager, {
          organizationId: application.organizationId,
          applicationId: application.id,
          actor: { type: 'user', id: actor.principal.userId },
          action: 'signing_key.revoked',
          resourceType: 'signing_key',
          resourceId: signingKey.id,
          requestId: actor.requestId,
          details: { applicationId: application.id, keyId: signingKey.keyId },
        });
      }
      return toSigningKey(current);
    });
  }
}

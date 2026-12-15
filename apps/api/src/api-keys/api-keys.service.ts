import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  ApiKey,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  Page,
  PageQuery,
} from '@shipmap/contracts';
import { ApiKeyEntity } from '@shipmap/database';
import type { ApiKeyScope } from '@shipmap/domain';
import { IsNull, type DataSource } from 'typeorm';
import { AccessService } from '../access/access.service';
import { AuditService } from '../audit/audit.service';
import type { Actor } from '../auth/current.decorator';
import type { ApiKeyPrincipal } from '../auth/principal';
import { apiKeyScopes, toApiKey } from '../common/mappers';
import { decodeCursor, toPage } from '../common/pagination';
import { constantTimeEqualHex, generateSecret, sha256Hex } from '../common/secrets';
import { CLOCK, DATA_SOURCE, type Clock } from '../providers';
import { formatApiKeyToken, parseApiKeyToken } from './api-key-token';

const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class ApiKeysService {
  constructor(
    @Inject(DATA_SOURCE) private readonly dataSource: DataSource,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async list(actor: Actor, applicationId: string, query: PageQuery): Promise<Page<ApiKey>> {
    await this.access.requireApplication(actor.principal, applicationId, 'credentials.manage');
    const cursor = decodeCursor(query.cursor);
    const builder = this.dataSource
      .getRepository(ApiKeyEntity)
      .createQueryBuilder('k')
      .where('k.application_id = :applicationId', { applicationId })
      .orderBy('k.created_at', 'ASC')
      .addOrderBy('k.id', 'ASC')
      .limit(query.limit + 1);
    if (cursor) {
      builder.andWhere('(k.created_at, k.id) > (:t, :i)', { t: cursor.createdAt, i: cursor.id });
    }
    return toPage(await builder.getMany(), query.limit, toApiKey);
  }

  async create(
    actor: Actor,
    applicationId: string,
    input: CreateApiKeyRequest,
  ): Promise<CreateApiKeyResponse> {
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      const { application } = await this.access.requireApplication(
        actor.principal,
        applicationId,
        'credentials.manage',
        manager,
      );
      const id = randomUUID();
      const secret = generateSecret();
      const apiKey = await manager.save(
        manager.create(ApiKeyEntity, {
          id,
          organizationId: application.organizationId,
          applicationId: application.id,
          name: input.name,
          secretHash: sha256Hex(secret),
          scopes: [...input.scopes],
          expiresAt: new Date(now.getTime() + input.expiresInDays * DAY_MS),
          createdByUserId: actor.principal.userId,
          lastUsedAt: null,
          revokedAt: null,
        }),
      );
      await this.audit.record(manager, {
        organizationId: application.organizationId,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'api_key.created',
        resourceType: 'api_key',
        resourceId: apiKey.id,
        requestId: actor.requestId,
        details: {
          applicationId: application.id,
          name: apiKey.name,
          scopes: apiKey.scopes,
          expiresAt: apiKey.expiresAt.toISOString(),
        },
      });
      return { apiKey: toApiKey(apiKey), secret: formatApiKeyToken(apiKey.id, secret) };
    });
  }

  /** Idempotent: revoking an already-revoked key returns it unchanged. */
  async revoke(actor: Actor, apiKeyId: string): Promise<ApiKey> {
    const { apiKey } = await this.access.requireApiKey(
      actor.principal,
      apiKeyId,
      'credentials.manage',
    );
    if (apiKey.revokedAt) {
      return toApiKey(apiKey);
    }
    const now = this.clock.now();
    return this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        ApiKeyEntity,
        { id: apiKey.id, revokedAt: IsNull() },
        { revokedAt: now },
      );
      if (result.affected === 0) {
        return toApiKey(await manager.findOneByOrFail(ApiKeyEntity, { id: apiKey.id }));
      }
      await this.audit.record(manager, {
        organizationId: apiKey.organizationId,
        actor: { type: 'user', id: actor.principal.userId },
        action: 'api_key.revoked',
        resourceType: 'api_key',
        resourceId: apiKey.id,
        requestId: actor.requestId,
        details: { applicationId: apiKey.applicationId, name: apiKey.name },
      });
      return toApiKey({ ...apiKey, revokedAt: now });
    });
  }

  /**
   * Authenticates a CI token. Returns null for malformed, unknown, revoked or
   * expired keys, and for keys that lack `requiredScope`.
   */
  async verify(token: string, requiredScope: ApiKeyScope): Promise<ApiKeyPrincipal | null> {
    const parsed = parseApiKeyToken(token);
    if (!parsed) {
      return null;
    }
    const apiKey = await this.dataSource.manager.findOneBy(ApiKeyEntity, { id: parsed.id });
    if (!apiKey || !constantTimeEqualHex(apiKey.secretHash, sha256Hex(parsed.secret))) {
      return null;
    }
    const now = this.clock.now();
    if (apiKey.revokedAt || apiKey.expiresAt <= now) {
      return null;
    }
    const scopes = apiKeyScopes(apiKey.scopes);
    if (!scopes.includes(requiredScope)) {
      return null;
    }
    await this.dataSource.manager.update(ApiKeyEntity, { id: apiKey.id }, { lastUsedAt: now });
    return {
      kind: 'api_key',
      apiKeyId: apiKey.id,
      organizationId: apiKey.organizationId,
      applicationId: apiKey.applicationId,
      scopes,
    };
  }
}

import {
  AuditLogEntity,
  MembershipEntity,
  OrganizationEntity,
  SystemBootstrapEntity,
  UserEntity,
} from '@shipmap/database';
import { isValidSlug, normalizeEmail } from '@shipmap/domain';
import { PasswordSchema } from '@shipmap/contracts';
import type { DataSource } from 'typeorm';
import { uniqueViolation } from '../common/db-errors';

export interface BootstrapOwnerInput {
  email: string;
  displayName: string;
  password: string;
  organizationSlug: string;
  organizationName: string;
}

export interface BootstrapOwnerResult {
  userId: string;
  organizationId: string;
}

export class BootstrapError extends Error {
  constructor(
    readonly reason: 'already_completed' | 'invalid_input' | 'email_taken' | 'slug_taken',
    message: string,
  ) {
    super(message);
    this.name = 'BootstrapError';
  }
}

/**
 * Creates the first active user, their organization and owner membership,
 * and makes that user the first instance administrator (ADR 0018).
 * Succeeds at most once per database: the singleton `system_bootstrap` row is
 * inserted in the same transaction, so a second run (or a concurrent one)
 * fails on its primary key and changes nothing.
 */
export async function bootstrapOwner(
  dataSource: DataSource,
  hashPassword: (password: string) => Promise<string>,
  input: BootstrapOwnerInput,
): Promise<BootstrapOwnerResult> {
  const email = normalizeEmail(input.email);
  const displayName = input.displayName.trim();
  const organizationName = input.organizationName.trim();
  if (!email) {
    throw new BootstrapError('invalid_input', 'A valid email address is required');
  }
  if (!isValidSlug(input.organizationSlug)) {
    throw new BootstrapError('invalid_input', 'Organization slug must be a lowercase slug');
  }
  if (
    !displayName ||
    displayName.length > 200 ||
    !organizationName ||
    organizationName.length > 200
  ) {
    throw new BootstrapError('invalid_input', 'Names must be 1–200 characters');
  }
  const password = PasswordSchema.safeParse(input.password);
  if (!password.success) {
    throw new BootstrapError(
      'invalid_input',
      `Password ${password.error.issues[0]?.message ?? 'is invalid'}`,
    );
  }

  if (await dataSource.manager.existsBy(SystemBootstrapEntity, { id: 1 })) {
    throw new BootstrapError('already_completed', 'Bootstrap has already been completed');
  }
  const passwordHash = await hashPassword(password.data);

  try {
    return await dataSource.transaction(async (manager) => {
      const user = await manager.save(
        manager.create(UserEntity, {
          emailNormalized: email,
          displayName,
          passwordHash,
          status: 'active',
          activationTokenHash: null,
          activationExpiresAt: null,
          // The person who set up the server is its first instance
          // administrator (ADR 0018), and the operator vouches for the
          // address (ADR 0022).
          isInstanceAdmin: true,
          emailVerifiedAt: new Date(),
        }),
      );
      const organization = await manager.save(
        manager.create(OrganizationEntity, {
          slug: input.organizationSlug,
          name: organizationName,
        }),
      );
      await manager.insert(MembershipEntity, {
        organizationId: organization.id,
        userId: user.id,
        role: 'owner',
      });
      await manager.insert(SystemBootstrapEntity, {
        id: 1,
        userId: user.id,
        organizationId: organization.id,
      });
      const audit = manager.create(AuditLogEntity, {
        organizationId: organization.id,
        applicationId: null,
        actorType: 'system',
        actorId: null,
        action: 'system.bootstrapped',
        resourceType: 'organization',
        resourceId: organization.id,
        requestId: null,
      });
      audit.details = { ownerUserId: user.id, slug: organization.slug, instanceAdmin: true };
      await manager.save(audit);
      return { userId: user.id, organizationId: organization.id };
    });
  } catch (error) {
    switch (uniqueViolation(error)) {
      case 'PK_system_bootstrap_id':
        throw new BootstrapError('already_completed', 'Bootstrap has already been completed');
      case 'UQ_users_email_normalized':
        throw new BootstrapError('email_taken', 'A user with this email already exists');
      case 'UQ_organizations_slug':
        throw new BootstrapError('slug_taken', 'Organization slug is already in use');
      default:
        throw error;
    }
  }
}

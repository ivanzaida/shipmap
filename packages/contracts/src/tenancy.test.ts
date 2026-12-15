import { describe, expect, it } from 'vitest';
import { LoginRequestSchema, ActivateAccountRequestSchema } from './auth';
import {
  CreateApiKeyRequestSchema,
  CreateOrganizationRequestSchema,
  UpdateApplicationRequestSchema,
} from './tenancy';

describe('M1 request schemas', () => {
  it('accepts a valid organization and rejects a bad slug', () => {
    expect(CreateOrganizationRequestSchema.safeParse({ slug: 'acme', name: 'Acme' }).success).toBe(
      true,
    );
    expect(CreateOrganizationRequestSchema.safeParse({ slug: 'Acme!', name: 'Acme' }).success).toBe(
      false,
    );
  });

  it('rejects API keys with unknown or duplicate scopes', () => {
    const base = { name: 'ci', expiresInDays: 30 };
    expect(
      CreateApiKeyRequestSchema.safeParse({ ...base, scopes: ['releases.write'] }).success,
    ).toBe(true);
    expect(
      CreateApiKeyRequestSchema.safeParse({ ...base, scopes: ['members.manage'] }).success,
    ).toBe(false);
    expect(
      CreateApiKeyRequestSchema.safeParse({ ...base, scopes: ['releases.read', 'releases.read'] })
        .success,
    ).toBe(false);
    expect(
      CreateApiKeyRequestSchema.safeParse({ ...base, scopes: ['releases.read'], expiresInDays: 0 })
        .success,
    ).toBe(false);
  });

  it('requires at least one field when updating an application', () => {
    expect(UpdateApplicationRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateApplicationRequestSchema.safeParse({ name: 'Desk' }).success).toBe(true);
  });

  it('bounds password length', () => {
    expect(
      LoginRequestSchema.safeParse({ email: 'a@b.c', password: 'x'.repeat(257) }).success,
    ).toBe(false);
    expect(
      ActivateAccountRequestSchema.safeParse({ activationToken: 't', password: 'short' }).success,
    ).toBe(false);
  });
});

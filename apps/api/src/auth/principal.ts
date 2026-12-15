import type { ApiKeyScope } from '@shipmap/domain';

/** A signed-in human, authenticated by an access token bound to a session. */
export interface UserPrincipal {
  kind: 'user';
  userId: string;
  sessionId: string;
}

/** A CI credential scoped to one application (used by publishing routes). */
export interface ApiKeyPrincipal {
  kind: 'api_key';
  apiKeyId: string;
  organizationId: string;
  applicationId: string;
  scopes: readonly ApiKeyScope[];
}

export type Principal = UserPrincipal | ApiKeyPrincipal;

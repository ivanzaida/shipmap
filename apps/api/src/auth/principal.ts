import type { ApiKeyScope } from '@shipmap/domain';

/** A signed-in human, authenticated by an access token bound to a session. */
export interface UserPrincipal {
  kind: 'user';
  userId: string;
  sessionId: string;
}

/** A CI credential scoped to one application (release routes only). */
export interface ApiKeyPrincipal {
  kind: 'api_key';
  apiKeyId: string;
  organizationId: string;
  applicationId: string;
  scopes: readonly ApiKeyScope[];
}

/**
 * A registered desktop installation (client protocol routes only). Not a human
 * identity and not proof of a trusted device.
 */
export interface InstallationPrincipal {
  kind: 'installation';
  installationId: string;
  applicationId: string;
}

/** Principals allowed on administrative and release routes. */
export type AdminPrincipal = UserPrincipal | ApiKeyPrincipal;

export type Principal = AdminPrincipal | InstallationPrincipal;

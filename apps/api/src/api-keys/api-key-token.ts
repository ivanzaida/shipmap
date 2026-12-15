import { formatToken, parseToken } from '../common/prefixed-token';

/** `shm_<key id without dashes>_<256-bit base64url secret>` */
export function formatApiKeyToken(id: string, secret: string): string {
  return formatToken('shm', id, secret);
}

export function parseApiKeyToken(token: string): { id: string; secret: string } | null {
  return parseToken('shm', token);
}

/**
 * `<prefix>_<resource id without dashes>_<256-bit base64url secret>`. Used for
 * CI API keys (`shm`), installation credentials (`smi`) and enrollment tokens
 * (`sme`, ADR 0016). Only the secret's
 * SHA-256 is stored; the id selects the row to compare against.
 */
export type TokenPrefix = 'shm' | 'smi' | 'sme';

export function formatToken(prefix: TokenPrefix, id: string, secret: string): string {
  return `${prefix}_${id.replace(/-/g, '')}_${secret}`;
}

export function parseToken(
  prefix: TokenPrefix,
  token: string,
): { id: string; secret: string } | null {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$`).exec(token);
  const hex = match?.[1];
  const secret = match?.[2];
  if (!hex || !secret) {
    return null;
  }
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { id, secret };
}

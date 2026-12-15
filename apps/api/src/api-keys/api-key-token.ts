const TOKEN_PATTERN = /^shm_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/;

/** `shm_<key id without dashes>_<256-bit base64url secret>` */
export function formatApiKeyToken(id: string, secret: string): string {
  return `shm_${id.replace(/-/g, '')}_${secret}`;
}

export function parseApiKeyToken(token: string): { id: string; secret: string } | null {
  const match = TOKEN_PATTERN.exec(token);
  const hex = match?.[1];
  const secret = match?.[2];
  if (!hex || !secret) {
    return null;
  }
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return { id, secret };
}

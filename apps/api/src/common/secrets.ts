import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** 256 bits of CSPRNG output, base64url-encoded without padding. */
export function generateSecret(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Hash for high-entropy random secrets (refresh, activation and API key
 * tokens). These are not passwords, so a fast hash is appropriate.
 */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

import { Injectable } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';

/**
 * Argon2id with the OWASP Password Storage Cheat Sheet baseline
 * (m = 19 MiB, t = 2, p = 1). Parameters are encoded in each hash, so they can
 * be raised later without invalidating stored hashes.
 */
const OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

@Injectable()
export class PasswordHasher {
  private dummyHash: Promise<string> | null = null;

  hash(password: string): Promise<string> {
    return hash(password, OPTIONS);
  }

  async verify(passwordHash: string, password: string): Promise<boolean> {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false;
    }
  }

  /**
   * Burns the same Argon2 cost as a real verification so that unknown or
   * inactive accounts are not distinguishable by response time.
   */
  async verifyAgainstDummy(password: string): Promise<void> {
    this.dummyHash ??= hash('shipmap-timing-equalizer', OPTIONS);
    await this.verify(await this.dummyHash, password);
  }
}

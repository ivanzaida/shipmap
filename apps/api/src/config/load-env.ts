import path from 'node:path';
import { config as loadDotenv } from 'dotenv';

/**
 * Loads the repository-level `.env` for local development. Real environment
 * variables always win because dotenv does not override existing values.
 */
export function loadRootDotenv(): void {
  const repoRoot = path.resolve(__dirname, '../../../..');
  loadDotenv({ path: path.join(repoRoot, '.env') });
}

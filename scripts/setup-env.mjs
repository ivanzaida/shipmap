import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targetPath = resolve(repoRoot, '.env');
const examplePath = resolve(repoRoot, '.env.example');

if (existsSync(targetPath)) {
  console.log('.env already exists; leaving it unchanged.');
  process.exit(0);
}

const password = randomBytes(24).toString('hex');
const secret = randomBytes(24).toString('hex');
const jwtSecret = randomBytes(48).toString('base64url');

const content = readFileSync(examplePath, 'utf8')
  .replaceAll('replace-with-generated-password', password)
  .replaceAll('replace-with-generated-secret', secret)
  .replaceAll('replace-with-generated-jwt-secret', jwtSecret);

writeFileSync(targetPath, content, { encoding: 'utf8', mode: 0o600 });
console.log('Created .env with generated local development secrets.');

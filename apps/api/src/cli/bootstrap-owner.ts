import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { createAppDataSource } from '@shipmap/database';
import { PasswordHasher } from '../auth/password-hasher';
import { BootstrapError, bootstrapOwner } from '../bootstrap/bootstrap-owner';
import { loadRootDotenv } from '../config/load-env';

const USAGE = `Usage: SHIPMAP_BOOTSTRAP_PASSWORD=... npm run bootstrap:owner -- \\
  --email <email> --name <display name> --org-slug <slug> --org-name <name>

Creates the first owner account and organization and makes that account the
first instance administrator (ADR 0018). Works once per database.
The password is read only from SHIPMAP_BOOTSTRAP_PASSWORD so it never appears
in process listings or shell history as an argument.`;

async function main(): Promise<number> {
  loadRootDotenv();
  const { values } = parseArgs({
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      'org-slug': { type: 'string' },
      'org-name': { type: 'string' },
      help: { type: 'boolean' },
    },
    strict: true,
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const databaseUrl = process.env.DATABASE_URL;
  const password = process.env.SHIPMAP_BOOTSTRAP_PASSWORD;
  const { email, name, 'org-slug': orgSlug, 'org-name': orgName } = values;
  if (!databaseUrl || !password || !email || !name || !orgSlug || !orgName) {
    console.error(USAGE);
    return 2;
  }

  const dataSource = createAppDataSource(databaseUrl);
  await dataSource.initialize();
  try {
    const hasher = new PasswordHasher();
    const result = await bootstrapOwner(dataSource, (value) => hasher.hash(value), {
      email,
      displayName: name,
      password,
      organizationSlug: orgSlug,
      organizationName: orgName,
    });
    console.log(
      `Bootstrap complete. Owner user ${result.userId} owns organization ${result.organizationId}.`,
    );
    return 0;
  } catch (error) {
    if (error instanceof BootstrapError) {
      console.error(`Bootstrap refused: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    await dataSource.destroy();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`Bootstrap failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);

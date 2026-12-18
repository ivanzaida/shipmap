import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { createAppDataSource } from '@shipmap/database';
import { GrantInstanceAdminError, grantInstanceAdmin } from '../bootstrap/grant-instance-admin';
import { loadRootDotenv } from '../config/load-env';

const USAGE = `Usage: npm run admin:grant -w @shipmap/api -- --email <email>

Makes an existing, active account an instance administrator (ADR 0018).
Needs DATABASE_URL, so only someone with access to the server can run it.
Use it once after upgrading an installation that has no administrator yet,
or to recover when every administrator is locked out. Further administrators
are best granted from the API by an existing one.`;

async function main(): Promise<number> {
  loadRootDotenv();
  const { values } = parseArgs({
    options: { email: { type: 'string' }, help: { type: 'boolean' } },
    strict: true,
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl || !values.email) {
    console.error(USAGE);
    return 2;
  }

  const dataSource = createAppDataSource(databaseUrl);
  await dataSource.initialize();
  try {
    const result = await grantInstanceAdmin(dataSource, values.email);
    console.log(
      result.changed
        ? `User ${result.userId} is now an instance administrator.`
        : `User ${result.userId} already is an instance administrator.`,
    );
    return 0;
  } catch (error) {
    if (error instanceof GrantInstanceAdminError) {
      console.error(`Refused: ${error.message}`);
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
    console.error(`Grant failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);

import 'reflect-metadata';
import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { createAppDataSource } from '../data-source';

type MigrationCommand = 'run' | 'revert' | 'show';

function loadRootEnv(): void {
  const repoRoot = path.resolve(__dirname, '../../../..');
  loadDotenv({ path: path.join(repoRoot, '.env') });
}

function parseCommand(argv: readonly string[]): MigrationCommand {
  const [command] = argv;
  if (command === 'run' || command === 'revert' || command === 'show') {
    return command;
  }
  throw new Error('Usage: migrate <run|revert|show>');
}

async function main(): Promise<number> {
  loadRootEnv();

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set. Run `npm run setup` or export DATABASE_URL.');
    return 1;
  }

  const command = parseCommand(process.argv.slice(2));
  const dataSource = createAppDataSource(databaseUrl);
  await dataSource.initialize();

  try {
    if (command === 'run') {
      const executed = await dataSource.runMigrations();
      if (executed.length === 0) {
        console.log('No pending migrations.');
      } else {
        for (const migration of executed) {
          console.log(`Applied migration ${migration.name}`);
        }
      }
    } else if (command === 'revert') {
      await dataSource.undoLastMigration();
      console.log('Reverted the last migration.');
    } else {
      const hasPending = await dataSource.showMigrations();
      console.log(hasPending ? 'Pending migrations exist.' : 'All migrations are up to date.');
    }
  } finally {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }

  return 0;
}

main()
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Migration failed: ${message}`);
    process.exitCode = 1;
  });

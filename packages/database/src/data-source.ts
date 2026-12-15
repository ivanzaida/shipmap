import 'reflect-metadata';
import path from 'node:path';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { OutboxEntity } from './entities/outbox.entity';

export function createAppDataSource(databaseUrl: string): DataSource {
  const options: DataSourceOptions = {
    type: 'postgres',
    url: databaseUrl,
    entities: [OutboxEntity],
    migrations: [path.join(__dirname, 'migrations', '*.{js,ts}')],
    migrationsTableName: 'shipmap_migrations',
    synchronize: false,
    migrationsRun: false,
    logging: false,
    extra: {
      connectionTimeoutMillis: 5000,
    },
  };

  return new DataSource(options);
}

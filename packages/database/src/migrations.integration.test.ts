import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataSource } from 'typeorm';
import { createAppDataSource } from './data-source';
import { OutboxEntity } from './entities/outbox.entity';

const databaseUrl = process.env.TEST_DATABASE_URL ?? '';
const describeIntegration = databaseUrl ? describe : describe.skip;

describeIntegration('database migrations', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = createAppDataSource(databaseUrl);
    await dataSource.initialize();
    await dataSource.runMigrations();
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  });

  it('creates the outbox table and persists an outbox row', async () => {
    const repository = dataSource.getRepository(OutboxEntity);
    const id = randomUUID();

    await repository.save(
      repository.create({
        id,
        eventType: 'shipmap.test.m0',
        payload: { milestone: 'M0' },
        processedAt: null,
      }),
    );

    const stored = await repository.findOneByOrFail({ id });
    expect(stored.eventType).toBe('shipmap.test.m0');
    expect(stored.payload).toEqual({ milestone: 'M0' });
    expect(stored.processedAt).toBeNull();

    await repository.delete({ id });
  });

  it('does not re-run applied migrations', async () => {
    const executed = await dataSource.runMigrations();
    expect(executed).toHaveLength(0);
  });
});

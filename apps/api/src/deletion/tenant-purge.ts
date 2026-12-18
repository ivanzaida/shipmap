import type { ApplicationRemovedCounts } from '@shipmap/contracts';
import type { EntityManager } from 'typeorm';

/**
 * Row-level deletion of channels, applications and organizations (ADR 0019).
 * Callers authorize first and run these inside one transaction.
 *
 * Every table that references an application-owned table, a channel or an
 * organization with RESTRICT / NO ACTION must be listed here (or cascade);
 * `deletion.integration.test.ts` checks that against `pg_constraint`.
 */

/**
 * Application-owned tables, in deletion order; each has `application_id`.
 * Children come before their parents because foreign keys are RESTRICT.
 */
export const APPLICATION_PURGE_TABLES = [
  'rollout_decisions',
  'rollouts',
  'channel_releases',
  'update_attempt_reports',
  'update_attempts',
  // Offer records (ADR 0016) reference the application with RESTRICT.
  'update_offers',
  'installations',
  'artifacts',
  'releases',
  'signing_keys',
  'api_keys',
  'webhook_deliveries',
  'webhook_endpoints',
  'incoming_webhooks',
  'notification_preferences',
  'channels',
  'applications',
] as const;

/** Tables a channel deletion handles itself (moved, deleted or refused). */
export const CHANNEL_HANDLED_TABLES = [
  'installations',
  'rollouts',
  'channel_releases',
  'incoming_webhooks',
  // The default channel is refused, so no application row refers to it.
  'applications',
] as const;

/** Tables an organization deletion handles besides the application purge. */
export const ORGANIZATION_HANDLED_TABLES = ['applications', 'memberships'] as const;

/** Transaction-local switch the release/artifact triggers honor (see migration). */
const PURGE_SETTING = 'shipmap.purge_application';

async function deleteCounted(
  manager: EntityManager,
  sql: string,
  parameters: unknown[],
): Promise<number> {
  const rows = await manager.query<{ n: number }[]>(
    `WITH d AS (${sql} RETURNING 1) SELECT count(*)::int AS n FROM d`,
    parameters,
  );
  return rows[0]?.n ?? 0;
}

/**
 * Locks an application and everything a rollout path could change, in the
 * order every rollout path uses: channels, then releases, then rollouts. The
 * application row comes first so concurrent inserts of children wait.
 */
async function lockApplication(manager: EntityManager, applicationId: string): Promise<void> {
  await manager.query(`SELECT id FROM applications WHERE id = $1 FOR UPDATE`, [applicationId]);
  await manager.query(`SELECT id FROM channels WHERE application_id = $1 ORDER BY id FOR UPDATE`, [
    applicationId,
  ]);
  await manager.query(`SELECT id FROM releases WHERE application_id = $1 ORDER BY id FOR UPDATE`, [
    applicationId,
  ]);
  await manager.query(`SELECT id FROM rollouts WHERE application_id = $1 ORDER BY id FOR UPDATE`, [
    applicationId,
  ]);
}

/**
 * Deletes every row of one application, including its releases and
 * artifacts, and its outbox events so the worker never fans out about it.
 * Object storage is not touched: purge it after the transaction commits.
 */
export async function purgeApplicationRows(
  manager: EntityManager,
  applicationId: string,
): Promise<ApplicationRemovedCounts> {
  await lockApplication(manager, applicationId);
  await manager.query(`SELECT set_config($1, $2, true)`, [PURGE_SETTING, applicationId]);

  await manager.query(`DELETE FROM outbox WHERE payload->>'applicationId' = $1`, [applicationId]);
  const deleted = new Map<string, number>();
  for (const table of APPLICATION_PURGE_TABLES) {
    if (table === 'channels') {
      // The default channel is referenced by the application row.
      await manager.query(`UPDATE applications SET default_channel_id = NULL WHERE id = $1`, [
        applicationId,
      ]);
    }
    const column = table === 'applications' ? 'id' : 'application_id';
    deleted.set(
      table,
      await deleteCounted(manager, `DELETE FROM "${table}" WHERE "${column}" = $1`, [
        applicationId,
      ]),
    );
  }

  await manager.query(`SELECT set_config($1, '', true)`, [PURGE_SETTING]);
  const count = (table: (typeof APPLICATION_PURGE_TABLES)[number]) => deleted.get(table) ?? 0;
  return {
    channels: count('channels'),
    releases: count('releases'),
    artifacts: count('artifacts'),
    rollouts: count('rollouts'),
    installations: count('installations'),
    signingKeys: count('signing_keys'),
    apiKeys: count('api_keys'),
    webhooks: count('webhook_endpoints'),
    incomingWebhooks: count('incoming_webhooks'),
  };
}

export interface ChannelRowsRemoved {
  installationsMoved: number;
  rolloutsDeleted: number;
  promotionsDeleted: number;
  incomingWebhooksDeleted: number;
}

/**
 * Removes one channel that the caller has locked and checked (not the
 * default channel, no active rollout). Its installations move to the
 * application's default channel; its finished rollouts, promotions and
 * incoming webhooks are deleted.
 */
export async function deleteChannelRows(
  manager: EntityManager,
  channelId: string,
  defaultChannelId: string,
): Promise<ChannelRowsRemoved> {
  const moved = await manager.query<{ n: number }[]>(
    `WITH u AS (UPDATE installations SET channel_id = $2 WHERE channel_id = $1 RETURNING 1)
     SELECT count(*)::int AS n FROM u`,
    [channelId, defaultChannelId],
  );
  await manager.query(
    `DELETE FROM rollout_decisions
      WHERE rollout_id IN (SELECT id FROM rollouts WHERE channel_id = $1)`,
    [channelId],
  );
  const rolloutsDeleted = await deleteCounted(
    manager,
    `DELETE FROM rollouts WHERE channel_id = $1`,
    [channelId],
  );
  const promotionsDeleted = await deleteCounted(
    manager,
    `DELETE FROM channel_releases WHERE channel_id = $1`,
    [channelId],
  );
  const incomingWebhooksDeleted = await deleteCounted(
    manager,
    `DELETE FROM incoming_webhooks WHERE channel_id = $1`,
    [channelId],
  );
  await manager.query(`DELETE FROM channels WHERE id = $1`, [channelId]);
  return {
    installationsMoved: moved[0]?.n ?? 0,
    rolloutsDeleted,
    promotionsDeleted,
    incomingWebhooksDeleted,
  };
}

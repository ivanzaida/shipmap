import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { createAppDataSource } from '@shipmap/database';
import { AuditService } from '../audit/audit.service';
import { loadRootDotenv } from '../config/load-env';
import { parseApiEnv } from '../config/env';
import { createS3Client } from '../s3-client';
import { S3ArtifactStorage } from '../storage/artifact-storage';
import { collectStorageGarbage, type GcReport } from '../storage/storage-gc';

const MIN_GRACE_HOURS = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const USAGE = `Usage: npm run storage:gc -w @shipmap/api -- [--apply] [--grace-hours <n>]
         [--application <id>] [--json]

Finds objects in the artifact bucket that no artifact row needs: abandoned
staging uploads, staging copies of finalized artifacts and finalized objects
whose row is gone. Without --apply it only reports (dry run). Objects newer
than the grace period (default 24 h, minimum ${MIN_GRACE_HOURS} h) are never
touched, nor are keys outside the staging/ and artifacts/ layouts. Deletions
are recorded in each application's audit log.`;

function printReport(report: GcReport): void {
  const mode = report.dryRun ? 'Dry run' : 'Applied';
  console.log(`${mode}: scanned ${report.scanned} objects.`);
  console.log(
    `Kept: ${report.kept.referenced} referenced, ${report.kept.pending_upload} pending uploads, ` +
      `${report.kept.verifying} copies being verified, ` +
      `${report.kept.recent} within the grace period, ${report.kept.unknown_layout} outside known layouts.`,
  );
  const bytes = report.orphans.reduce((sum, orphan) => sum + orphan.size, 0);
  console.log(`Orphans: ${report.orphans.length} objects, ${bytes} bytes.`);
  for (const orphan of report.orphans) {
    console.log(
      `  ${orphan.reason}\t${orphan.size}\t${orphan.lastModified.toISOString()}\t${orphan.key}`,
    );
  }
  if (!report.dryRun) {
    console.log(`Deleted ${report.deleted} objects (${report.deletedBytes} bytes).`);
  }
  for (const failure of report.failed) {
    console.error(`  could not delete ${failure.key}: ${failure.error}`);
  }
  if (report.dryRun && report.orphans.length > 0) {
    console.log('Run again with --apply to delete them.');
  }
}

async function main(): Promise<number> {
  loadRootDotenv();
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      'grace-hours': { type: 'string', default: '24' },
      application: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean' },
    },
    strict: true,
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const graceHours = Number(values['grace-hours']);
  if (!Number.isFinite(graceHours) || graceHours < MIN_GRACE_HOURS) {
    console.error(`--grace-hours must be a number of at least ${MIN_GRACE_HOURS}.\n\n${USAGE}`);
    return 2;
  }
  if (values.application !== undefined && !UUID.test(values.application)) {
    console.error(`--application must be an application id (UUID).\n\n${USAGE}`);
    return 2;
  }

  const config = parseApiEnv();
  const storage = new S3ArtifactStorage(
    createS3Client(config),
    createS3Client(config),
    config.S3_BUCKET,
  );
  const dataSource = createAppDataSource(config.DATABASE_URL);
  await dataSource.initialize();
  try {
    const report = await collectStorageGarbage({
      dataSource,
      storage,
      audit: new AuditService(),
      now: new Date(),
      graceSeconds: Math.round(graceHours * 3600),
      apply: values.apply,
      applicationId: values.application,
    });
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReport(report);
    }
    return report.failed.length > 0 ? 1 : 0;
  } finally {
    await dataSource.destroy();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`Storage GC failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);

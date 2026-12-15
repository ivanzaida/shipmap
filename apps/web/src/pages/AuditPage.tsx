import { AuditEntrySchema } from '@shipmap/contracts';
import { formatDate } from '../components/status';
import { CursorTable } from './CursorTable';

export function AuditPage({ orgId }: { orgId: string }) {
  return (
    <CursorTable
      title="Audit log"
      queryKey={['audit', orgId]}
      path={`/v1/organizations/${orgId}/audit`}
      item={AuditEntrySchema}
      columns={['When', 'Actor', 'Action', 'Resource']}
      rowKey={(entry) => entry.id}
      row={(entry) => [
        formatDate(entry.createdAt),
        `${entry.actorType}${entry.actorId ? ` ${entry.actorId.slice(0, 8)}` : ''}`,
        entry.action,
        `${entry.resourceType}${entry.resourceId ? ` ${entry.resourceId.slice(0, 8)}` : ''}`,
      ]}
    />
  );
}

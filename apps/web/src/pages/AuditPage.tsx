import { MenuItem, Stack, TextField } from '@mui/material';
import { AuditEntrySchema } from '@shipmap/contracts';
import { useState } from 'react';
import { formatDate } from '../components/status';
import { CursorTable } from './CursorTable';

export function AuditPage({ orgId }: { orgId: string }) {
  const [actorType, setActorType] = useState('');
  const [action, setAction] = useState('');
  const [resourceType, setResourceType] = useState('');
  const params = new URLSearchParams();
  if (actorType) params.set('actorType', actorType);
  if (/^[a-z_.]{1,100}$/.test(action.trim())) params.set('action', action.trim());
  if (/^[a-z_]{1,64}$/.test(resourceType.trim())) params.set('resourceType', resourceType.trim());
  const query = params.toString();

  return (
    <Stack spacing={2}>
      <Stack direction="row" spacing={1}>
        <TextField
          select
          size="small"
          label="Actor"
          value={actorType}
          onChange={(e) => setActorType(e.target.value)}
          sx={{ minWidth: 140 }}
        >
          <MenuItem value="">any</MenuItem>
          <MenuItem value="user">user</MenuItem>
          <MenuItem value="api_key">api_key</MenuItem>
          <MenuItem value="system">system</MenuItem>
          <MenuItem value="incoming_webhook">incoming_webhook</MenuItem>
        </TextField>
        <TextField
          size="small"
          label="Action (e.g. release.revoked)"
          value={action}
          onChange={(e) => setAction(e.target.value)}
        />
        <TextField
          size="small"
          label="Resource type (e.g. rollout)"
          value={resourceType}
          onChange={(e) => setResourceType(e.target.value)}
        />
      </Stack>
      <CursorTable
        title="Audit log"
        queryKey={['audit', orgId, query]}
        path={`/v1/organizations/${orgId}/audit${query ? `?${query}` : ''}`}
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
    </Stack>
  );
}

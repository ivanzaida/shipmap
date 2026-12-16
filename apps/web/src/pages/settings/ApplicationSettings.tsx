import {
  Button,
  FormControlLabel,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import { ApplicationSchema, ChannelSchema, pageSchema, type Application } from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api/client';
import { MutationError, useApiMutation } from '../../components/mutation';
import { QueryState } from '../../components/status';

const ChannelPage = pageSchema(ChannelSchema);

function ApplicationForm({
  application,
  canManage,
}: {
  application: Application;
  canManage: boolean;
}) {
  const [name, setName] = useState(application.name);
  const channels = useQuery({
    queryKey: ['channels', application.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${application.id}/channels?limit=100`, ChannelPage, signal),
  });
  const update = useApiMutation(
    (body: Record<string, unknown>) =>
      api.patch(`/v1/applications/${application.id}`, body, ApplicationSchema),
    [['application', application.id], ['applications']],
  );
  return (
    <Stack spacing={2} sx={{ maxWidth: 520 }}>
      <Stack direction="row" spacing={1}>
        <TextField
          size="small"
          label="Name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={!canManage}
          sx={{ flexGrow: 1 }}
        />
        {canManage && (
          <Button
            variant="outlined"
            disabled={name.trim() === '' || name === application.name || update.isPending}
            onClick={() => update.mutate({ name })}
          >
            Rename
          </Button>
        )}
      </Stack>
      <Typography variant="body2" color="text.secondary">
        Public application id (embed in the desktop app): <code>{application.id}</code>
      </Typography>
      <FormControlLabel
        control={
          <Switch
            checked={application.registrationEnabled}
            disabled={!canManage || update.isPending}
            onChange={(event) => update.mutate({ registrationEnabled: event.target.checked })}
          />
        }
        label="Accept new installations"
      />
      <FormControlLabel
        control={
          <Switch
            checked={application.updateReportingEnabled}
            disabled={!canManage || update.isPending}
            onChange={(event) => update.mutate({ updateReportingEnabled: event.target.checked })}
          />
        }
        label="Store update-attempt reports (update telemetry)"
      />
      <QueryState query={channels}>
        {(page) => (
          <TextField
            select
            size="small"
            label="Default channel"
            value={application.defaultChannelId ?? ''}
            disabled={!canManage || update.isPending}
            onChange={(event) => update.mutate({ defaultChannelId: event.target.value })}
          >
            {page.items.map((channel) => (
              <MenuItem key={channel.id} value={channel.id}>
                {channel.name} ({channel.slug})
              </MenuItem>
            ))}
          </TextField>
        )}
      </QueryState>
      <MutationError error={update.error} />
    </Stack>
  );
}

export function ApplicationSettings({ appId, canManage }: { appId: string; canManage: boolean }) {
  const application = useQuery({
    queryKey: ['application', appId],
    queryFn: ({ signal }) => api.get(`/v1/applications/${appId}`, ApplicationSchema, signal),
  });
  return (
    <QueryState query={application}>
      {(data) => <ApplicationForm key={data.id} application={data} canManage={canManage} />}
    </QueryState>
  );
}

export function NewApplication({
  orgId,
  onCreated,
}: {
  orgId: string;
  onCreated: (id: string) => void;
}) {
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const create = useApiMutation(
    () => api.post(`/v1/organizations/${orgId}/applications`, { slug, name }, ApplicationSchema),
    [['applications', orgId]],
    (application) => {
      setSlug('');
      setName('');
      onCreated(application.id);
    },
  );
  return (
    <Stack spacing={1} sx={{ maxWidth: 520 }}>
      <Stack direction="row" spacing={1}>
        <TextField
          size="small"
          label="Slug"
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
        />
        <TextField
          size="small"
          label="Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button
          variant="outlined"
          disabled={!slug || !name || create.isPending}
          onClick={() => create.mutate(undefined)}
        >
          Create
        </Button>
      </Stack>
      <Typography variant="caption" color="text.secondary">
        A public &quot;stable&quot; channel is created as the default channel.
      </Typography>
      <MutationError error={create.error} />
    </Stack>
  );
}

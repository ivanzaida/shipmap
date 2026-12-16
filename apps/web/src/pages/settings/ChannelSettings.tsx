import {
  Button,
  MenuItem,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
} from '@mui/material';
import { ChannelSchema, pageSchema, type Channel, type Page } from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api/client';
import { MutationError, useApiMutation, useOptimisticMutation } from '../../components/mutation';
import { QueryState } from '../../components/status';

const ChannelPage = pageSchema(ChannelSchema);

export function ChannelSettings({ appId, canManage }: { appId: string; canManage: boolean }) {
  const channels = useQuery({
    queryKey: ['channels', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/channels?limit=100`, ChannelPage, signal),
  });
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'private'>('private');
  const create = useApiMutation(
    () => api.post(`/v1/applications/${appId}/channels`, { slug, name, visibility }, ChannelSchema),
    [['channels', appId]],
    () => {
      setSlug('');
      setName('');
    },
  );
  const toggle = useOptimisticMutation({
    queryKey: ['channels', appId],
    mutationFn: (input: { id: string; visibility: Channel['visibility'] }) =>
      api.patch(`/v1/channels/${input.id}`, { visibility: input.visibility }, ChannelSchema),
    apply: (page: Page<Channel>, input) => ({
      ...page,
      items: page.items.map((channel) =>
        channel.id === input.id ? { ...channel, visibility: input.visibility } : channel,
      ),
    }),
  });

  return (
    <Stack spacing={2}>
      <QueryState query={channels}>
        {(page) => (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Channel</TableCell>
                <TableCell>Slug</TableCell>
                <TableCell>Public (clients may choose it)</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {page.items.map((channel) => (
                <TableRow key={channel.id}>
                  <TableCell>{channel.name}</TableCell>
                  <TableCell>{channel.slug}</TableCell>
                  <TableCell>
                    <Switch
                      size="small"
                      checked={channel.visibility === 'public'}
                      disabled={!canManage}
                      onChange={(event) =>
                        toggle.mutate({
                          id: channel.id,
                          visibility: event.target.checked ? 'public' : 'private',
                        })
                      }
                      slotProps={{ input: { 'aria-label': `${channel.slug} is public` } }}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </QueryState>
      {canManage && (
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
          <TextField
            select
            size="small"
            label="Visibility"
            value={visibility}
            onChange={(e) => setVisibility(e.target.value === 'public' ? 'public' : 'private')}
          >
            <MenuItem value="private">private</MenuItem>
            <MenuItem value="public">public</MenuItem>
          </TextField>
          <Button
            variant="outlined"
            disabled={!slug || !name || create.isPending}
            onClick={() => create.mutate(undefined)}
          >
            Add channel
          </Button>
        </Stack>
      )}
      <MutationError error={create.error ?? toggle.error} />
    </Stack>
  );
}

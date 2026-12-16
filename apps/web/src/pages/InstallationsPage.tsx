import { MenuItem, Stack, TextField } from '@mui/material';
import { ChannelSchema, InstallationSchema, pageSchema } from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api/client';
import { formatDate } from '../components/status';
import { CursorTable } from './CursorTable';

const ChannelPage = pageSchema(ChannelSchema);

export function InstallationsPage({ appId }: { appId: string }) {
  const [platform, setPlatform] = useState('');
  const [channelId, setChannelId] = useState('');
  const [version, setVersion] = useState('');
  const channels = useQuery({
    queryKey: ['channels', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/channels?limit=100`, ChannelPage, signal),
  });
  const slugs = new Map(channels.data?.items.map((channel) => [channel.id, channel.slug]) ?? []);
  const params = new URLSearchParams();
  if (platform) params.set('platform', platform);
  if (channelId) params.set('channelId', channelId);
  if (version.trim()) params.set('version', version.trim());
  const query = params.toString();

  return (
    <Stack spacing={2}>
      <Stack direction="row" spacing={1}>
        <TextField
          select
          size="small"
          label="Platform"
          value={platform}
          onChange={(e) => setPlatform(e.target.value)}
          sx={{ minWidth: 140 }}
        >
          <MenuItem value="">any</MenuItem>
          <MenuItem value="windows">windows</MenuItem>
          <MenuItem value="macos">macos</MenuItem>
          <MenuItem value="linux">linux</MenuItem>
        </TextField>
        <TextField
          select
          size="small"
          label="Channel"
          value={channelId}
          onChange={(e) => setChannelId(e.target.value)}
          sx={{ minWidth: 140 }}
        >
          <MenuItem value="">any</MenuItem>
          {channels.data?.items.map((channel) => (
            <MenuItem key={channel.id} value={channel.id}>
              {channel.slug}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          size="small"
          label="Exact version"
          value={version}
          onChange={(e) => setVersion(e.target.value)}
        />
      </Stack>
      <CursorTable
        title="Installations"
        queryKey={['installations', appId, query]}
        path={`/v1/applications/${appId}/installations${query ? `?${query}` : ''}`}
        item={InstallationSchema}
        columns={['Installation', 'Target', 'Version', 'Channel', 'Last seen']}
        rowKey={(i) => i.id}
        row={(i) => [
          i.id.slice(0, 8),
          `${i.platform}/${i.arch}/${i.packageType}`,
          i.currentVersion,
          slugs.get(i.channelId) ?? i.channelId.slice(0, 8),
          formatDate(i.lastSeenAt),
        ]}
      />
    </Stack>
  );
}

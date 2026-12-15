import { Card, CardContent, Chip, Stack, Typography } from '@mui/material';
import {
  ChannelDistributionSchema,
  ChannelSchema,
  pageSchema,
  type Channel,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { QueryState } from '../components/status';
import { RolloutPanel } from './RolloutPanel';

const ChannelPage = pageSchema(ChannelSchema);

function ChannelCard({ channel }: { channel: Channel }) {
  const distribution = useQuery({
    queryKey: ['distribution', channel.id],
    // Scheduler decisions happen in the background; keep the view current.
    refetchInterval: 15_000,
    queryFn: ({ signal }) =>
      api.get(`/v1/channels/${channel.id}/distribution`, ChannelDistributionSchema, signal),
  });
  return (
    <Card variant="outlined">
      <CardContent>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
          <Typography variant="subtitle1" sx={{ flexGrow: 1 }}>
            {channel.name}{' '}
            <Typography component="span" color="text.secondary">
              ({channel.slug})
            </Typography>
          </Typography>
          <Chip size="small" label={channel.visibility} variant="outlined" />
        </Stack>
        <QueryState query={distribution}>
          {(data) => (
            <Stack spacing={1}>
              <Typography variant="body2">
                Baseline:{' '}
                {data.baseline
                  ? data.baseline.version
                  : 'none (no update for installs outside a rollout)'}
              </Typography>
              {data.activeRollout ? (
                <RolloutPanel rollout={data.activeRollout} />
              ) : (
                <Typography variant="body2" color="text.secondary">
                  No active rollout.
                </Typography>
              )}
            </Stack>
          )}
        </QueryState>
      </CardContent>
    </Card>
  );
}

export function ChannelsPage({ appId }: { appId: string }) {
  const channels = useQuery({
    queryKey: ['channels', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/channels?limit=100`, ChannelPage, signal),
  });
  return (
    <>
      <Typography variant="h6" sx={{ mb: 2 }}>
        Channels and rollouts
      </Typography>
      <QueryState query={channels} empty={(page) => page.items.length === 0}>
        {(page) => (
          <Stack spacing={2}>
            {page.items.map((channel) => (
              <ChannelCard key={channel.id} channel={channel} />
            ))}
          </Stack>
        )}
      </QueryState>
    </>
  );
}

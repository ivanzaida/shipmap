import { Card, CardContent, Chip, LinearProgress, Stack, Typography } from '@mui/material';
import {
  ChannelDistributionSchema,
  ChannelSchema,
  pageSchema,
  type Channel,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { QueryState, formatBps, formatDate } from '../components/status';

const ChannelPage = pageSchema(ChannelSchema);

function ChannelCard({ channel }: { channel: Channel }) {
  const distribution = useQuery({
    queryKey: ['distribution', channel.id],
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
                <Stack spacing={0.5}>
                  <Typography variant="body2">
                    Rollout of {data.activeRollout.version}: {data.activeRollout.status} ·{' '}
                    {formatBps(data.activeRollout.percentageBps)} of installations eligible ·
                    started {formatDate(data.activeRollout.createdAt)}
                  </Typography>
                  <LinearProgress
                    variant="determinate"
                    value={data.activeRollout.percentageBps / 100}
                    color={data.activeRollout.status === 'paused' ? 'warning' : 'primary'}
                    aria-label="Rollout eligibility"
                  />
                  <Typography variant="caption" color="text.secondary">
                    Eligibility is not adoption: see Overview for installed versions.
                  </Typography>
                </Stack>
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

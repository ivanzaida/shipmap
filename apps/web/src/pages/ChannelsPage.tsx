import { Button, Card, CardContent, Chip, Stack, Typography } from '@mui/material';
import {
  ChannelDistributionSchema,
  ChannelSchema,
  pageSchema,
  type Channel,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api/client';
import { ConfirmDialog, MutationError, useApiMutation } from '../components/mutation';
import { QueryState } from '../components/status';
import { RolloutPanel } from './RolloutPanel';
import { StartRolloutForm } from './StartRolloutForm';

const ChannelPage = pageSchema(ChannelSchema);

function ChannelCard({
  appId,
  channel,
  canPublish,
}: {
  appId: string;
  channel: Channel;
  canPublish: boolean;
}) {
  const distribution = useQuery({
    queryKey: ['distribution', channel.id],
    // Scheduler decisions happen in the background; keep the view current.
    refetchInterval: 15_000,
    queryFn: ({ signal }) =>
      api.get(`/v1/channels/${channel.id}/distribution`, ChannelDistributionSchema, signal),
  });
  const [withdrawing, setWithdrawing] = useState<{ releaseId: string; version: string } | null>(
    null,
  );
  const withdraw = useApiMutation(
    (releaseId: string) =>
      api.send('POST', `/v1/channels/${channel.id}/releases/${releaseId}/withdraw`),
    [
      ['distribution', channel.id],
      ['channel-releases', channel.id],
    ],
    () => setWithdrawing(null),
  );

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
            <Stack spacing={1.5}>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <Typography variant="body2">
                  Baseline:{' '}
                  {data.baseline
                    ? data.baseline.version
                    : 'none (no update for installs outside a rollout)'}
                </Typography>
                {canPublish && data.baseline && (
                  <Button
                    size="small"
                    color="warning"
                    onClick={() =>
                      data.baseline &&
                      setWithdrawing({
                        releaseId: data.baseline.releaseId,
                        version: data.baseline.version,
                      })
                    }
                  >
                    Withdraw from channel
                  </Button>
                )}
              </Stack>
              {data.activeRollout ? (
                <RolloutPanel rollout={data.activeRollout} canPublish={canPublish} />
              ) : canPublish ? (
                <StartRolloutForm appId={appId} channelId={channel.id} />
              ) : (
                <Typography variant="body2" color="text.secondary">
                  No active rollout.
                </Typography>
              )}
              <MutationError error={withdraw.error} />
            </Stack>
          )}
        </QueryState>
        <ConfirmDialog
          open={withdrawing !== null}
          title={`Withdraw ${withdrawing?.version ?? ''} from ${channel.slug}?`}
          confirmLabel="Withdraw"
          busy={withdraw.isPending}
          onConfirm={() => withdrawing && withdraw.mutate(withdrawing.releaseId)}
          onClose={() => setWithdrawing(null)}
        >
          New offers in this channel stop and the channel falls back to its previous approved
          release. The release stays published in other channels. Withdrawal cannot be undone.
        </ConfirmDialog>
      </CardContent>
    </Card>
  );
}

export function ChannelsPage({ appId, canPublish }: { appId: string; canPublish: boolean }) {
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
              <ChannelCard
                key={channel.id}
                appId={appId}
                channel={channel}
                canPublish={canPublish}
              />
            ))}
          </Stack>
        )}
      </QueryState>
    </>
  );
}

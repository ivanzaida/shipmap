import { Box, Button, Link, Skeleton, Stack, Typography } from '@mui/material';
import {
  ChannelDistributionSchema,
  ChannelSchema,
  MemberSchema,
  RolloutDecisionSchema,
  pageSchema,
  type Application,
  type Channel,
  type ChannelDistribution,
  type Rollout,
  type RolloutDecision,
} from '@shipmap/contracts';
import { useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api/client';
import { ConfirmDialog, MutationError, useApiMutation } from '../components/mutation';
import { Mono, PageBody, PageHeader, Panel, StatusBadge } from '../components/ui';
import { tokens } from '../theme';
import { ChannelHeadPanel } from './ChannelHeadPanel';
import { DecisionHistory, RolloutCard, time } from './RolloutCard';
import { StartRolloutDialog } from './StartRolloutDialog';

const ChannelPage = pageSchema(ChannelSchema);
const DecisionPage = pageSchema(RolloutDecisionSchema);
const MemberPage = pageSchema(MemberSchema);

function ChannelTitle({ channel, size }: { channel: Channel; size: number }) {
  return (
    <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center' }}>
      <Typography sx={{ fontSize: size, fontWeight: 600 }}>{channel.name}</Typography>
      <Mono color={tokens.textTertiary}>{channel.slug}</Mono>
      <StatusBadge tone="neutral" label={channel.visibility} />
    </Stack>
  );
}

function StaleNote({ query }: { query: UseQueryResult<ChannelDistribution> }) {
  if (!query.isError || !query.data) return null;
  return (
    <Typography sx={{ fontSize: 12, color: tokens.warning }}>
      Could not refresh. Showing data from {time(new Date(query.dataUpdatedAt).toISOString())}.
    </Typography>
  );
}

export function ChannelsPage({
  app,
  orgId,
  canPublish,
  canManage,
  onNewChannel,
  onViewHealth,
  onOpenReleases,
}: {
  app: Application;
  orgId: string;
  canPublish: boolean;
  canManage: boolean;
  onNewChannel: () => void;
  onViewHealth: (rollout: Rollout, channelSlug: string) => void;
  onOpenReleases: () => void;
}) {
  const channels = useQuery({
    queryKey: ['channels', app.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/channels?limit=100`, ChannelPage, signal),
  });
  const items = channels.data?.items ?? [];
  const distributions = useQueries({
    queries: items.map((channel) => ({
      queryKey: ['distribution', channel.id],
      // Scheduler decisions happen in the background; keep the view current.
      refetchInterval: 15_000,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/channels/${channel.id}/distribution`, ChannelDistributionSchema, signal),
    })),
  });
  const active = items
    .map((channel, index) => ({ channel, rollout: distributions[index]?.data?.activeRollout }))
    .filter((entry): entry is { channel: Channel; rollout: Rollout } => Boolean(entry.rollout));
  const [focused, setFocused] = useState<string | null>(null);
  const focus = active.find((entry) => entry.rollout.id === focused) ?? active[0] ?? null;
  const decisions = useQueries({
    queries: active.map(({ rollout }) => ({
      queryKey: ['rollout-decisions', rollout.id],
      refetchInterval: 15_000,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/rollouts/${rollout.id}/decisions?limit=20`, DecisionPage, signal),
    })),
  });
  const decisionsOf = (rolloutId: string): RolloutDecision[] =>
    decisions[active.findIndex((entry) => entry.rollout.id === rolloutId)]?.data?.items ?? [];
  const members = useQuery({
    queryKey: ['members', orgId],
    retry: false,
    queryFn: ({ signal }) =>
      api.get(`/v1/organizations/${orgId}/members?limit=100`, MemberPage, signal),
  });
  const emailOf = (userId: string | null) =>
    members.data?.items.find((member) => member.userId === userId)?.email ?? null;
  const actorName = (decision: RolloutDecision) =>
    decision.actorType === 'user'
      ? (emailOf(decision.actorId) ?? 'a user')
      : decision.actorType.replace('_', ' ');

  const [starting, setStarting] = useState<{ channel: Channel; baseline: string | null } | null>(
    null,
  );
  const [withdrawing, setWithdrawing] = useState<{
    channel: Channel;
    releaseId: string;
    version: string;
  } | null>(null);
  const withdraw = useApiMutation(
    (input: { channelId: string; releaseId: string }) =>
      api.send('POST', `/v1/channels/${input.channelId}/releases/${input.releaseId}/withdraw`),
    [['distribution'], ['channel-releases']],
    () => setWithdrawing(null),
  );

  return (
    <>
      <PageHeader
        breadcrumb={`${app.name}  /  Channels`}
        title="Channels and rollouts"
        actions={
          canManage && (
            <Button variant="outlined" startIcon={<Plus />} onClick={onNewChannel}>
              New channel
            </Button>
          )
        }
      />
      <PageBody>
        {channels.isError ? (
          <Panel padded>
            <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
              <Typography sx={{ flexGrow: 1, color: tokens.danger }}>
                Could not load channels.
              </Typography>
              <Button variant="outlined" onClick={() => void channels.refetch()}>
                Retry
              </Button>
            </Stack>
          </Panel>
        ) : (
          <Stack
            direction={{ xs: 'column', lg: 'row' }}
            spacing={3.5}
            sx={{ alignItems: { xs: 'stretch', lg: 'flex-start' } }}
          >
            <Stack spacing={2.5} sx={{ flexGrow: 1, minWidth: 0 }}>
              {channels.isPending &&
                [0, 1].map((row) => <Skeleton key={row} variant="rectangular" height={120} />)}
              {items.map((channel, index) => {
                const query = distributions[index];
                const data = query?.data;
                const rollout = data?.activeRollout ?? null;
                const baseline = data?.baseline ?? null;
                const withdrawLink = canPublish && baseline && (
                  <Link
                    component="button"
                    onClick={() =>
                      setWithdrawing({
                        channel,
                        releaseId: baseline.releaseId,
                        version: baseline.version,
                      })
                    }
                    sx={{ fontSize: 12, color: tokens.textTertiary }}
                  >
                    Withdraw
                  </Link>
                );
                if (!data) {
                  return query?.isError ? (
                    <Panel key={channel.id} padded>
                      <ChannelTitle channel={channel} size={15} />
                      <Typography sx={{ mt: 1, color: tokens.danger }}>
                        Could not load this channel.
                      </Typography>
                    </Panel>
                  ) : (
                    <Skeleton key={channel.id} variant="rectangular" height={80} />
                  );
                }
                if (rollout) {
                  return (
                    <Stack
                      key={channel.id}
                      spacing={2.5}
                      onClick={() => setFocused(rollout.id)}
                      sx={{
                        outline:
                          active.length > 1 && focus?.rollout.id === rollout.id
                            ? `2px solid ${tokens.accentSoft}`
                            : 'none',
                        outlineOffset: 6,
                      }}
                    >
                      <Stack
                        direction="row"
                        sx={{ justifyContent: 'space-between', alignItems: 'center' }}
                      >
                        <ChannelTitle channel={channel} size={18} />
                        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                          <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                            Baseline for everyone else
                          </Typography>
                          <Mono size={13} weight={500}>
                            {baseline?.version ?? 'none'}
                          </Mono>
                          {withdrawLink}
                        </Stack>
                      </Stack>
                      <StaleNote query={query} />
                      <RolloutCard
                        rollout={rollout}
                        channelName={channel.name}
                        decisions={decisionsOf(rollout.id)}
                        canPublish={canPublish}
                        startedBy={emailOf(
                          decisionsOf(rollout.id).find((d) => d.decision === 'started')?.actorId ??
                            null,
                        )}
                        onViewHealth={() => onViewHealth(rollout, channel.slug)}
                        onRevoke={onOpenReleases}
                      />
                      <Panel sx={{ px: 3, py: 2 }}>
                        <ChannelHeadPanel appId={app.id} slug={channel.slug} divider={false} />
                      </Panel>
                    </Stack>
                  );
                }
                return (
                  <Panel key={channel.id} sx={{ px: 3, py: 2.25 }}>
                    <Stack
                      direction="row"
                      spacing={2}
                      sx={{ justifyContent: 'space-between', alignItems: 'center' }}
                    >
                      <Stack spacing={0.75}>
                        <ChannelTitle channel={channel} size={15} />
                        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                          <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                            {baseline
                              ? `Baseline ${baseline.version} · no rollout in progress`
                              : 'No baseline and no rollout · installs on this channel are not offered updates'}
                          </Typography>
                          {withdrawLink}
                        </Stack>
                        <StaleNote query={query} />
                      </Stack>
                      {canPublish && (
                        <Button
                          variant="contained"
                          startIcon={<Plus />}
                          onClick={() =>
                            setStarting({ channel, baseline: baseline?.version ?? null })
                          }
                        >
                          Start rollout
                        </Button>
                      )}
                    </Stack>
                    <ChannelHeadPanel appId={app.id} slug={channel.slug} />
                  </Panel>
                );
              })}
              <MutationError error={withdraw.error} />
            </Stack>
            <Box sx={{ position: { lg: 'sticky' }, top: 24 }}>
              <DecisionHistory
                version={focus?.rollout.version ?? null}
                decisions={focus ? decisionsOf(focus.rollout.id) : []}
                loading={focus !== null && (decisions[active.indexOf(focus)]?.isPending ?? false)}
                stageCount={focus?.rollout.policy?.stages.length ?? null}
                actorName={actorName}
              />
            </Box>
          </Stack>
        )}
      </PageBody>
      {starting && (
        <StartRolloutDialog
          appId={app.id}
          channel={starting.channel}
          baselineVersion={starting.baseline}
          onClose={() => setStarting(null)}
        />
      )}
      <ConfirmDialog
        open={withdrawing !== null}
        title={`Withdraw ${withdrawing?.version ?? ''} from ${withdrawing?.channel.name ?? ''}?`}
        confirmLabel="Withdraw"
        busy={withdraw.isPending}
        onConfirm={() =>
          withdrawing &&
          withdraw.mutate({ channelId: withdrawing.channel.id, releaseId: withdrawing.releaseId })
        }
        onClose={() => setWithdrawing(null)}
      >
        {withdrawing?.channel.name} falls back to its previous approved release and never offers{' '}
        {withdrawing?.version} again. An active rollout of {withdrawing?.version} here is cancelled.
        Other channels are unaffected.
      </ConfirmDialog>
    </>
  );
}

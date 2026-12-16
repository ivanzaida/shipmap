import { Alert, Box, Button, Menu, MenuItem, Skeleton, Stack, Typography } from '@mui/material';
import {
  ChannelDistributionSchema,
  ChannelSchema,
  MetricsOverviewSchema,
  ReleaseSchema,
  UpdateMetricsSchema,
  pageSchema,
  type Application,
  type MetricsOverview,
  type RoleName,
  type UpdateMetrics,
} from '@shipmap/contracts';
import { useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api } from '../api/client';
import { can } from '../auth/permissions';
import { formatBps } from '../components/status';
import {
  Eyebrow,
  Mono,
  PageBody,
  PageHeader,
  Panel,
  PanelHeading,
  Segmented,
  StatusBadge,
  formatCount,
} from '../components/ui';
import { tokens } from '../theme';
import { GetStarted } from './GetStarted';
import type { SettingsTab } from './SettingsPage';

const ReleasePage = pageSchema(ReleaseSchema);
const ChannelPage = pageSchema(ChannelSchema);
const ADOPTION_COLORS = ['#1D63D8', '#9AA2AE', '#6E9BE6', '#C5CBD3', '#545C68', '#E1E4E8'];
const SMALL_SAMPLE = 30;

/** Which update attempts the health panel counts. */
export type HealthScope =
  | { kind: 'all' }
  | { kind: 'release'; id: string; version: string }
  | { kind: 'rollout'; id: string; version: string; channel: string };

const scopeLabel = (scope: HealthScope): string =>
  scope.kind === 'all'
    ? 'All releases'
    : scope.kind === 'release'
      ? `Release ${scope.version}`
      : `Rollout of ${scope.version} · ${scope.channel}`;

function PanelError({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
      <Typography sx={{ flexGrow: 1, color: tokens.danger }}>Could not load {what}.</Typography>
      <Button variant="outlined" size="small" onClick={onRetry}>
        Retry
      </Button>
    </Stack>
  );
}

function BarRow({ label, count, max }: { label: string; count: number; max: number }) {
  return (
    <Stack spacing={0.625}>
      <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
        <Mono>{label}</Mono>
        <Mono color={tokens.textSecondary}>{formatCount(count)}</Mono>
      </Stack>
      <Box sx={{ height: 4, bgcolor: tokens.surfaceSunken }}>
        <Box sx={{ height: 4, bgcolor: tokens.ink, width: `${max ? (count / max) * 100 : 0}%` }} />
      </Box>
    </Stack>
  );
}

function SidePanel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Panel sx={{ px: 2.5, py: 2.25 }}>
      <Stack spacing={1.5}>
        <Typography sx={{ fontWeight: 600 }}>{title}</Typography>
        {children}
      </Stack>
    </Panel>
  );
}

function Fleet({
  app,
  days,
  scope,
  overview,
  statusOf,
}: {
  app: Application;
  days: number;
  scope: HealthScope;
  overview: UseQueryResult<MetricsOverview>;
  statusOf: (version: string) => ReactNode;
}) {
  if (overview.isError) {
    return (
      <Panel padded>
        <PanelError what="installations" onRetry={() => void overview.refetch()} />
      </Panel>
    );
  }
  const data = overview.data;
  if (!data) {
    return (
      <Panel padded>
        <Skeleton height={36} width="40%" />
        <Skeleton height={14} />
        <Skeleton height={140} variant="rectangular" sx={{ mt: 2 }} />
      </Panel>
    );
  }
  if (data.registeredInstallations === 0) {
    return (
      <Panel padded>
        <Stack spacing={0.5}>
          <Typography sx={{ fontSize: 15, fontWeight: 600 }}>No installations seen yet</Typography>
          <Typography sx={{ color: tokens.textSecondary }}>
            Installations appear once a build with this application's ID starts and checks for
            updates.
          </Typography>
        </Stack>
      </Panel>
    );
  }
  const total = data.activeInstallations;
  const versions = data.versions.slice(0, ADOPTION_COLORS.length);
  const platformMax = Math.max(0, ...data.platforms.map((row) => row.installations));
  const channelMax = Math.max(0, ...data.channels.map((row) => row.installations));
  return (
    <Stack direction="row" spacing={3} sx={{ alignItems: 'flex-start' }}>
      <Panel padded sx={{ flexGrow: 1 }}>
        <Stack spacing={2.5}>
          <PanelHeading
            title="Version adoption"
            subtitle={
              scope.kind === 'all'
                ? `Installations seen in the last ${days === 1 ? 'day' : `${days} days`}, by the version they run`
                : `All installations of ${app.name} in the last ${days === 1 ? 'day' : `${days} days`} · not filtered by ${scope.kind}`
            }
            right={
              <Stack sx={{ alignItems: 'flex-end' }} spacing={0.25}>
                <Mono size={28} weight={500}>
                  {formatCount(total)}
                </Mono>
                <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
                  active of {formatCount(data.registeredInstallations)} registered
                </Typography>
              </Stack>
            }
          />
          {total === 0 ? (
            <Typography sx={{ color: tokens.textSecondary }}>
              No installation checked for updates in this window.
            </Typography>
          ) : (
            <>
              <Stack direction="row" spacing="2px" sx={{ height: 14 }}>
                {versions.map((row, index) => (
                  <Box
                    key={row.version}
                    title={`${row.version}: ${formatBps(row.shareBps)}`}
                    sx={{
                      flexGrow: row.installations,
                      bgcolor: ADOPTION_COLORS[index],
                      minWidth: 2,
                    }}
                  />
                ))}
              </Stack>
              <Box>
                {data.versions.map((row, index) => (
                  <Stack
                    key={row.version}
                    direction="row"
                    spacing={1.25}
                    sx={{
                      alignItems: 'center',
                      py: 1.125,
                      borderBottom:
                        index === data.versions.length - 1 ? 0 : `1px solid ${tokens.border}`,
                    }}
                  >
                    <Box
                      sx={{
                        width: 10,
                        height: 10,
                        flexShrink: 0,
                        bgcolor: ADOPTION_COLORS[index] ?? tokens.border,
                      }}
                    />
                    <Mono size={13} weight={500}>
                      {row.version}
                    </Mono>
                    {statusOf(row.version)}
                    <Box sx={{ flexGrow: 1 }} />
                    <Mono>{formatCount(row.installations)}</Mono>
                    <Box sx={{ width: 52, textAlign: 'right' }}>
                      <Mono color={tokens.textTertiary}>{formatBps(row.shareBps)}</Mono>
                    </Box>
                  </Stack>
                ))}
              </Box>
            </>
          )}
        </Stack>
      </Panel>
      <Stack spacing={2} sx={{ width: 340, flexShrink: 0 }}>
        <SidePanel title="Platforms">
          {data.platforms.length === 0 ? (
            <Typography sx={{ color: tokens.textTertiary }}>—</Typography>
          ) : (
            data.platforms.map((row) => (
              <BarRow
                key={`${row.platform}/${row.arch}`}
                label={`${row.platform} / ${row.arch}`}
                count={row.installations}
                max={platformMax}
              />
            ))
          )}
        </SidePanel>
        <SidePanel title="Channels">
          {data.channels.length === 0 ? (
            <Typography sx={{ color: tokens.textTertiary }}>—</Typography>
          ) : (
            data.channels.map((row) => (
              <BarRow
                key={row.channelId}
                label={row.slug}
                count={row.installations}
                max={channelMax}
              />
            ))
          )}
        </SidePanel>
      </Stack>
    </Stack>
  );
}

function Figure({
  label,
  value,
  note,
  color = tokens.ink,
  last,
}: {
  label: string;
  value: string;
  note: string;
  color?: string;
  last?: boolean;
}) {
  return (
    <Stack
      spacing={0.5}
      sx={{ flex: 1, px: 2.5, borderRight: last ? 0 : `1px solid ${tokens.border}` }}
    >
      <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>{label}</Typography>
      <Mono size={24} weight={500} color={color}>
        {value}
      </Mono>
      <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>{note}</Typography>
    </Stack>
  );
}

const rate = (part: number, whole: number) => (whole === 0 ? null : (part / whole) * 10000);

function Health({
  app,
  days,
  scope,
  onScope,
  releases,
  updates,
  statusOf,
}: {
  app: Application;
  days: number;
  scope: HealthScope;
  onScope: (scope: HealthScope) => void;
  releases: { id: string; version: string }[];
  updates: UseQueryResult<UpdateMetrics>;
  statusOf: (version: string) => ReactNode;
}) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const window = days === 1 ? 'day' : `${days} days`;
  const subtitle =
    scope.kind === 'all'
      ? `Update attempts started in the last ${window}. Each attempt counts once, by its final outcome.`
      : scope.kind === 'release'
        ? `Attempts to install ${scope.version} started in the last ${window}, in every channel.`
        : `Attempts of the ${scope.channel} rollout of ${scope.version} started in the last ${window}, across all its stages.`;
  const data = updates.data;
  const failColor = (bps: number | null) =>
    bps !== null && bps >= 500 ? tokens.danger : tokens.ink;

  return (
    <Panel>
      <Box sx={{ px: 3.5, pt: 2.75, pb: 2.25 }}>
        <PanelHeading
          title="Update health"
          subtitle={subtitle}
          right={
            <>
              <Box
                component="button"
                type="button"
                onClick={(event) => setMenu(event.currentTarget)}
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1,
                  px: 1.5,
                  py: '7px',
                  cursor: 'pointer',
                  fontFamily: tokens.fontUi,
                  fontSize: 12,
                  fontWeight: 500,
                  color: scope.kind === 'all' ? tokens.ink : tokens.accent,
                  bgcolor: scope.kind === 'all' ? tokens.surface : tokens.accentSoft,
                  border: `1px solid ${scope.kind === 'all' ? tokens.borderStrong : tokens.accent}`,
                  whiteSpace: 'nowrap',
                }}
              >
                {scopeLabel(scope)}
                <ChevronDown size={12} />
              </Box>
              <Menu anchorEl={menu} open={menu !== null} onClose={() => setMenu(null)}>
                <MenuItem
                  selected={scope.kind === 'all'}
                  onClick={() => {
                    setMenu(null);
                    onScope({ kind: 'all' });
                  }}
                >
                  All releases
                </MenuItem>
                {releases.map((release) => (
                  <MenuItem
                    key={release.id}
                    selected={scope.kind === 'release' && scope.id === release.id}
                    onClick={() => {
                      setMenu(null);
                      onScope({ kind: 'release', id: release.id, version: release.version });
                    }}
                  >
                    Release {release.version}
                  </MenuItem>
                ))}
                {scope.kind === 'rollout' && <MenuItem selected>{scopeLabel(scope)}</MenuItem>}
              </Menu>
            </>
          }
        />
      </Box>
      {!app.updateReportingEnabled && (
        <Alert severity="warning" sx={{ mx: 3.5, mb: 2 }}>
          Update reporting is off for {app.name}. Turn it on in Settings to measure update health.
        </Alert>
      )}
      {updates.isError ? (
        <Box sx={{ px: 3.5, pb: 3 }}>
          <PanelError what="update health" onRetry={() => void updates.refetch()} />
        </Box>
      ) : !data ? (
        <Box sx={{ px: 3.5, pb: 3 }}>
          <Skeleton height={80} variant="rectangular" />
        </Box>
      ) : (
        <>
          <Stack direction="row" sx={{ px: 1, pb: 2.75 }}>
            <Figure
              label="Finished attempts"
              value={formatCount(data.terminalAttempts)}
              note="denominator for both rates"
            />
            <Figure
              label="Succeeded"
              value={formatBps(data.successRateBps)}
              note={`${formatCount(data.succeeded)} of ${formatCount(data.terminalAttempts)}`}
            />
            <Figure
              label="Failed"
              value={formatBps(data.failureRateBps)}
              color={data.failed > 0 ? tokens.danger : tokens.ink}
              note={`${formatCount(data.failed)} of ${formatCount(data.terminalAttempts)}`}
            />
            <Figure
              label="Pending"
              value={formatCount(data.pendingAttempts)}
              color={data.overduePendingAttempts > 0 ? tokens.warning : tokens.ink}
              note={`${formatCount(data.overduePendingAttempts)} silent for more than 24 h`}
              last
            />
          </Stack>
          {data.terminalAttempts > 0 && data.terminalAttempts < SMALL_SAMPLE && (
            <Typography sx={{ px: 3.5, pb: 2, fontSize: 12, color: tokens.warning }}>
              Only {data.terminalAttempts} finished attempts. Too few to judge.
            </Typography>
          )}
          <Stack
            direction={{ xs: 'column', lg: 'row' }}
            sx={{ borderTop: `1px solid ${tokens.border}` }}
          >
            <Box
              sx={{
                flexGrow: 1,
                minWidth: 0,
                borderRight: { lg: `1px solid ${tokens.border}` },
                borderBottom: { xs: `1px solid ${tokens.border}`, lg: 0 },
              }}
            >
              <Stack
                direction="row"
                sx={{
                  px: 3.5,
                  height: 36,
                  alignItems: 'center',
                  bgcolor: tokens.surfaceHeader,
                  borderBottom: `1px solid ${tokens.border}`,
                }}
              >
                <Box sx={{ flexGrow: 1 }}>
                  <Eyebrow>Release</Eyebrow>
                </Box>
                {['Succeeded', 'Failed', 'Failure rate', 'Pending'].map((head, index) => (
                  <Box key={head} sx={{ width: [110, 90, 160, 90][index], textAlign: 'right' }}>
                    <Eyebrow>{head}</Eyebrow>
                  </Box>
                ))}
              </Stack>
              {data.byRelease.length === 0 ? (
                <Typography sx={{ px: 3.5, py: 2, color: tokens.textSecondary }}>
                  No update attempts in this window.
                </Typography>
              ) : (
                data.byRelease.map((row, index) => {
                  const finished = row.succeeded + row.failed;
                  const bps = rate(row.failed, finished);
                  return (
                    <Stack
                      key={row.releaseId}
                      direction="row"
                      sx={{
                        px: 3.5,
                        height: 52,
                        alignItems: 'center',
                        borderBottom:
                          index === data.byRelease.length - 1 ? 0 : `1px solid ${tokens.border}`,
                      }}
                    >
                      <Stack direction="row" spacing={1} sx={{ flexGrow: 1, alignItems: 'center' }}>
                        <Mono size={13} weight={500}>
                          {row.version}
                        </Mono>
                        {statusOf(row.version)}
                      </Stack>
                      <Box sx={{ width: 110, textAlign: 'right' }}>
                        <Mono size={13}>{formatCount(row.succeeded)}</Mono>
                      </Box>
                      <Box sx={{ width: 90, textAlign: 'right' }}>
                        <Mono size={13}>{formatCount(row.failed)}</Mono>
                      </Box>
                      <Stack
                        direction="row"
                        spacing={1}
                        sx={{ width: 160, justifyContent: 'flex-end', alignItems: 'center' }}
                      >
                        <Mono size={11} color={tokens.textTertiary}>
                          {row.failed} / {finished}
                        </Mono>
                        <Mono
                          size={13}
                          weight={500}
                          color={failColor(bps === null ? null : Math.round(bps))}
                        >
                          {formatBps(bps === null ? null : Math.round(bps))}
                        </Mono>
                      </Stack>
                      <Box sx={{ width: 90, textAlign: 'right' }}>
                        <Mono size={13}>{formatCount(row.pending)}</Mono>
                      </Box>
                    </Stack>
                  );
                })
              )}
            </Box>
            <Stack spacing={1.5} sx={{ width: { lg: 340 }, flexShrink: 0, px: 3, py: 2.25 }}>
              <Typography sx={{ fontWeight: 600 }}>Most frequent failure codes</Typography>
              {data.topErrors.length === 0 ? (
                <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
                  No failures in this window.
                </Typography>
              ) : (
                data.topErrors.map((row) => (
                  <Stack
                    key={row.errorCode}
                    direction="row"
                    sx={{ justifyContent: 'space-between' }}
                  >
                    <Mono>{row.errorCode}</Mono>
                    <Mono color={tokens.textSecondary}>{formatCount(row.attempts)}</Mono>
                  </Stack>
                ))
              )}
              <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
                Codes come from the SDK and updater; there are no free-form messages or crash data.
              </Typography>
            </Stack>
          </Stack>
        </>
      )}
    </Panel>
  );
}

/** Adoption and update health. Every share shows its denominator and window. */
export function OverviewPage({
  app,
  role,
  justCreated,
  scope,
  onScope,
  onOpenSettings,
  onOpenChannels,
}: {
  app: Application;
  role: RoleName | null;
  justCreated: boolean;
  scope: HealthScope;
  onScope: (scope: HealthScope) => void;
  onOpenSettings: (tab: SettingsTab) => void;
  onOpenChannels: () => void;
}) {
  const [days, setDays] = useState(7);
  const metrics = can(role, 'metrics.read');
  const releases = useQuery({
    queryKey: ['releases', app.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/releases?limit=100`, ReleasePage, signal),
  });
  const channels = useQuery({
    queryKey: ['channels', app.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/channels?limit=100`, ChannelPage, signal),
  });
  const distributions = useQueries({
    queries: (channels.data?.items ?? []).map((channel) => ({
      queryKey: ['distribution', channel.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/channels/${channel.id}/distribution`, ChannelDistributionSchema, signal),
    })),
  });
  const overview = useQuery({
    queryKey: ['metrics-overview', app.id, days],
    enabled: metrics,
    queryFn: ({ signal }) =>
      api.get(
        `/v1/applications/${app.id}/metrics/overview?windowDays=${days}`,
        MetricsOverviewSchema,
        signal,
      ),
  });
  const filter =
    scope.kind === 'release'
      ? `&releaseId=${scope.id}`
      : scope.kind === 'rollout'
        ? `&rolloutId=${scope.id}`
        : '';
  const updates = useQuery({
    queryKey: ['metrics-updates', app.id, days, filter],
    enabled: metrics,
    queryFn: ({ signal }) =>
      api.get(
        `/v1/applications/${app.id}/metrics/updates?windowDays=${days}${filter}`,
        UpdateMetricsSchema,
        signal,
      ),
  });

  const published = (releases.data?.items ?? []).filter((release) => release.status !== 'draft');
  const revoked = new Set(
    published.filter((release) => release.status === 'revoked').map((release) => release.version),
  );
  const rolling = new Set(
    distributions
      .map((query) => query.data?.activeRollout)
      .filter((rollout) => rollout && (rollout.status === 'running' || rollout.status === 'paused'))
      .map((rollout) => rollout?.version),
  );
  const statusOf = (version: string) =>
    revoked.has(version) ? (
      <StatusBadge tone="danger" label="revoked" />
    ) : rolling.has(version) ? (
      <StatusBadge tone="accent" label="rolling out" />
    ) : null;

  const breadcrumb =
    scope.kind === 'rollout'
      ? `${app.name}  /  Overview  /  Rollout of ${scope.version} in ${scope.channel}`
      : `${app.name}  /  Overview`;
  const showChecklist = releases.isSuccess && published.length === 0;

  return (
    <>
      <PageHeader
        breadcrumb={breadcrumb}
        title={showChecklist && justCreated ? `${app.name} is ready` : 'Overview'}
        actions={
          metrics &&
          !showChecklist && (
            <Segmented
              label="Metrics window"
              value={days}
              onChange={setDays}
              options={[
                { value: 1, label: '1 day' },
                { value: 7, label: '7 days' },
                { value: 30, label: '30 days' },
              ]}
            />
          )
        }
      />
      <PageBody>
        {showChecklist ? (
          <GetStarted
            app={app}
            canManageKeys={can(role, 'credentials.manage')}
            onOpenSettings={onOpenSettings}
            onOpenChannels={onOpenChannels}
          />
        ) : !metrics ? (
          <Panel padded>
            <Typography sx={{ color: tokens.textSecondary }}>
              Update metrics are available to analysts, publishers, admins and owners. Your role (
              {role ?? 'none'}) can browse releases, channels and installations.
            </Typography>
          </Panel>
        ) : (
          <>
            <Fleet app={app} days={days} scope={scope} overview={overview} statusOf={statusOf} />
            <Health
              app={app}
              days={days}
              scope={scope}
              onScope={onScope}
              releases={published.map((release) => ({ id: release.id, version: release.version }))}
              updates={updates}
              statusOf={statusOf}
            />
          </>
        )}
      </PageBody>
    </>
  );
}

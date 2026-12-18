import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  Link,
  Menu,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import {
  ApplicationSchema,
  ChannelDistributionSchema,
  ChannelSchema,
  EnrollmentTokenSchema,
  InstallationSchema,
  PlatformSchema,
  pageSchema,
  type Application,
  type Channel,
  type Installation,
} from '@shipmap/contracts';
import { useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query';
import { Lock, Monitor, Search, Ticket, X } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { api } from '../api/client';
import { ConfirmDialog, MutationError, useApiMutation } from '../components/mutation';
import { QueryState } from '../components/status';
import { useToast } from '../components/toast';
import {
  CopyButton,
  Mono,
  PageBody,
  PageHeader,
  Panel,
  StatusBadge,
  formatDay,
} from '../components/ui';
import { tokens } from '../theme';
import {
  DialogHeader,
  OptionCard,
  RowMenuButton,
  TwoLine,
  dayMonthTime,
  offering,
  settingsTableSx,
} from './settings/parts';

const ChannelPage = pageSchema(ChannelSchema);
const InstallationPage = pageSchema(InstallationSchema);
const TokenPage = pageSchema(EnrollmentTokenSchema);
const PAGE_SIZE = 50;
const PLATFORMS = PlatformSchema.options;
const Uuid = z.uuid();

const short = (id: string) => `${id.slice(0, 8)}…`;

/** "4 min ago", "3 h ago", "yesterday", "41 days ago". */
function timeAgo(value: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

const isStale = (value: string) => Date.now() - new Date(value).getTime() > 7 * 86_400_000;

/** A select or text input in the filter bar, without a label above it. */
function FilterSelect({
  label,
  value,
  onChange,
  width,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  width: number;
  children: ReactNode;
}) {
  return (
    <TextField
      select
      size="small"
      hiddenLabel
      value={value}
      onChange={(event) => onChange(event.target.value)}
      sx={{ width }}
      slotProps={{
        htmlInput: { 'aria-label': label },
        select: { displayEmpty: true },
      }}
    >
      {children}
    </TextField>
  );
}

export function InstallationsPage({
  app,
  canManage,
  canReadTokens,
  tokenFilter,
  onClearToken,
  onOpenSettings,
}: {
  app: Application;
  canManage: boolean;
  /** Owners and admins can read enrollment token names (ADR 0016). */
  canReadTokens: boolean;
  /** Only what this enrollment token enrolled, from its Show installations. */
  tokenFilter: { id: string; name: string } | null;
  onClearToken: () => void;
  onOpenSettings: () => void;
}) {
  const toast = useToast();
  const [platform, setPlatform] = useState('');
  const [channelId, setChannelId] = useState('');
  const [versionInput, setVersionInput] = useState('');
  const [idInput, setIdInput] = useState('');
  const [version, setVersion] = useState('');
  const [menu, setMenu] = useState<{ anchor: HTMLElement; installation: Installation } | null>(
    null,
  );
  const [moving, setMoving] = useState<Installation | null>(null);
  const [deleting, setDeleting] = useState<Installation | null>(null);

  // Typing the version waits a moment before reloading the list.
  useEffect(() => {
    const timer = setTimeout(() => setVersion(versionInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [versionInput]);
  const idText = idInput.trim();
  const idValid = idText === '' || Uuid.safeParse(idText).success;

  const application = useQuery({
    queryKey: ['application', app.id],
    queryFn: ({ signal }) => api.get(`/v1/applications/${app.id}`, ApplicationSchema, signal),
  });
  const channels = useQuery({
    queryKey: ['channels', app.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/channels?limit=100`, ChannelPage, signal),
  });
  const channelById = new Map(channels.data?.items.map((channel) => [channel.id, channel]) ?? []);
  const enrollmentTokens = useQuery({
    queryKey: ['enrollment-tokens', app.id],
    enabled: canReadTokens,
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/enrollment-tokens?limit=100`, TokenPage, signal),
  });
  const tokenName = (id: string) =>
    enrollmentTokens.data?.items.find((token) => token.id === id)?.name;

  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (platform) params.set('platform', platform);
  if (channelId) params.set('channelId', channelId);
  if (version) params.set('version', version);
  if (idText && idValid) params.set('id', idText);
  if (tokenFilter) params.set('enrollmentTokenId', tokenFilter.id);
  const filtered = params.size > 1;
  const query = params.toString();
  const installations = useInfiniteQuery({
    queryKey: ['installations', app.id, query],
    initialPageParam: null as string | null,
    enabled: idValid,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        `/v1/applications/${app.id}/installations?${query}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
        InstallationPage,
        signal,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
  const clear = () => {
    setPlatform('');
    setChannelId('');
    setVersionInput('');
    setVersion('');
    setIdInput('');
    onClearToken();
  };

  const remove = useApiMutation(
    (installation: Installation) => api.send('DELETE', `/v1/installations/${installation.id}`),
    [['installations', app.id]],
    () => {
      if (deleting) toast(`${short(deleting.id)} deleted`);
      setDeleting(null);
    },
  );

  return (
    <>
      <PageHeader breadcrumb={`${app.name}  /  Installations`} title="Installations" />
      <PageBody gap={20}>
        {application.data?.registrationEnabled === false && (
          <Stack
            direction="row"
            spacing={1.25}
            sx={{ alignItems: 'center', px: 1.5, py: 1.25, bgcolor: tokens.warningSoft }}
          >
            <Lock size={14} color={tokens.warning} style={{ flexShrink: 0 }} />
            <Typography sx={{ fontSize: 12, color: tokens.warning, flexGrow: 1 }}>
              New installations are closed. Existing ones keep updating; a deleted installation
              cannot register again.
            </Typography>
            <Link component="button" type="button" onClick={onOpenSettings} sx={{ fontSize: 12 }}>
              Open Settings · General
            </Link>
          </Stack>
        )}

        <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
          <FilterSelect label="Platform" value={platform} onChange={setPlatform} width={160}>
            <MenuItem value="">Any platform</MenuItem>
            {PLATFORMS.map((value) => (
              <MenuItem key={value} value={value}>
                {value}
              </MenuItem>
            ))}
          </FilterSelect>
          <FilterSelect label="Channel" value={channelId} onChange={setChannelId} width={180}>
            <MenuItem value="">Any channel</MenuItem>
            {channels.data?.items.map((channel) => (
              <MenuItem key={channel.id} value={channel.id}>
                {channel.name}
              </MenuItem>
            ))}
          </FilterSelect>
          {tokenFilter && (
            <Stack
              direction="row"
              spacing={0.75}
              sx={{ alignItems: 'center', pl: 1.25, pr: 0.5, py: 0.5, bgcolor: tokens.accentSoft }}
            >
              <Ticket size={13} color={tokens.accent} />
              <Typography sx={{ fontSize: 12, color: tokens.accent }}>
                Enrolled with {tokenFilter.name}
              </Typography>
              <Box
                component="button"
                type="button"
                aria-label="Clear the token filter"
                onClick={onClearToken}
                sx={{
                  display: 'flex',
                  border: 0,
                  bgcolor: 'transparent',
                  cursor: 'pointer',
                  p: 0.25,
                }}
              >
                <X size={13} color={tokens.accent} />
              </Box>
            </Stack>
          )}
          <TextField
            size="small"
            hiddenLabel
            placeholder="Exact version, e.g. 1.0.0"
            value={versionInput}
            onChange={(event) => setVersionInput(event.target.value)}
            sx={{ width: 220 }}
            slotProps={{ htmlInput: { 'aria-label': 'Exact version', maxLength: 128 } }}
          />
          <TextField
            size="small"
            hiddenLabel
            placeholder="Installation ID"
            value={idInput}
            error={!idValid}
            onChange={(event) => setIdInput(event.target.value)}
            sx={{ width: 320 }}
            slotProps={{
              htmlInput: {
                'aria-label': 'Installation ID',
                spellCheck: false,
                style: { fontFamily: tokens.fontData, fontSize: 12 },
              },
              input: {
                startAdornment: (
                  <Search size={14} color={tokens.textSecondary} style={{ marginRight: 8 }} />
                ),
              },
            }}
          />
          {filtered || versionInput || idInput ? (
            <Link component="button" type="button" onClick={clear} sx={{ fontSize: 12 }}>
              Clear filters
            </Link>
          ) : null}
          <Box sx={{ flexGrow: 1 }} />
          <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
            Oldest first · {PAGE_SIZE} at a time
          </Typography>
        </Stack>
        {!idValid && (
          <Typography sx={{ fontSize: 11, color: tokens.danger, mt: '-12px !important' }}>
            Paste the full installation ID, e.g. 3f2a91c0-77d1-4c53-9a0e-…, as the SDK reports it.
          </Typography>
        )}

        {idValid && (
          <QueryState query={installations}>
            {(data) => {
              const items = data.pages.flatMap((page) => page.items);
              if (items.length === 0) {
                return filtered ? (
                  <Panel sx={{ px: 2.5, py: 2.5 }}>
                    <Stack spacing={1} sx={{ alignItems: 'flex-start' }}>
                      <Typography sx={{ color: tokens.textSecondary }}>
                        No installations match these filters.
                      </Typography>
                      <Link component="button" type="button" onClick={clear} sx={{ fontSize: 12 }}>
                        Clear filters
                      </Link>
                    </Stack>
                  </Panel>
                ) : (
                  <EmptyState appId={app.id} />
                );
              }
              return (
                <Stack spacing={2}>
                  <Panel>
                    <Table sx={settingsTableSx}>
                      <TableHead>
                        <TableRow>
                          <TableCell>Installation</TableCell>
                          <TableCell sx={{ width: 210 }}>Target</TableCell>
                          <TableCell sx={{ width: 150 }}>Version</TableCell>
                          <TableCell sx={{ width: 190 }}>Channel</TableCell>
                          <TableCell sx={{ width: 170 }}>Last seen</TableCell>
                          <TableCell sx={{ width: 52 }} />
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {items.map((installation) => {
                          const channel = channelById.get(installation.channelId);
                          const stale = isStale(installation.lastSeenAt);
                          return (
                            <TableRow key={installation.id} sx={{ height: 58 }}>
                              <TableCell>
                                <TwoLine
                                  primary={
                                    <Stack
                                      direction="row"
                                      spacing={0.25}
                                      sx={{ alignItems: 'center' }}
                                    >
                                      <Mono size={12} weight={500}>
                                        {short(installation.id)}
                                      </Mono>
                                      <CopyButton
                                        value={installation.id}
                                        label="Copy installation ID"
                                      />
                                    </Stack>
                                  }
                                  secondary={`registered ${formatDay(installation.createdAt)}`}
                                />
                              </TableCell>
                              <TableCell>
                                <TwoLine
                                  primary={
                                    <Box component="span" sx={{ color: tokens.ink }}>
                                      {installation.platform} · {installation.arch}
                                    </Box>
                                  }
                                  secondary={installation.packageType}
                                />
                              </TableCell>
                              <TableCell>
                                <TwoLine
                                  primary={<Mono size={12}>{installation.currentVersion}</Mono>}
                                  secondary={
                                    installation.sdkVersion
                                      ? `SDK ${installation.sdkVersion}`
                                      : undefined
                                  }
                                />
                              </TableCell>
                              <TableCell>
                                <TwoLine
                                  primary={
                                    <Stack
                                      direction="row"
                                      spacing={1}
                                      sx={{ alignItems: 'center' }}
                                    >
                                      <Mono size={12}>{channel?.slug ?? '…'}</Mono>
                                      {channel?.visibility === 'private' && (
                                        <StatusBadge tone="neutral" label="private" />
                                      )}
                                    </Stack>
                                  }
                                  secondary={
                                    installation.enrollmentTokenId
                                      ? `via token ${tokenName(installation.enrollmentTokenId) ?? ''}`.trim()
                                      : undefined
                                  }
                                />
                              </TableCell>
                              <TableCell>
                                <TwoLine
                                  primary={
                                    <Box
                                      component="span"
                                      sx={{ color: stale ? tokens.textTertiary : tokens.ink }}
                                    >
                                      {timeAgo(installation.lastSeenAt)}
                                    </Box>
                                  }
                                  secondary={dayMonthTime(installation.lastSeenAt)}
                                />
                              </TableCell>
                              <TableCell align="right">
                                {canManage && (
                                  <RowMenuButton
                                    label={`Actions for ${installation.id}`}
                                    onOpen={(anchor) => setMenu({ anchor, installation })}
                                  />
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </Panel>
                  <Stack
                    direction="row"
                    sx={{ alignItems: 'center', justifyContent: 'space-between' }}
                  >
                    <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                      {installations.hasNextPage
                        ? `Showing ${items.length} installations`
                        : `All ${items.length} ${items.length === 1 ? 'installation' : 'installations'} shown`}
                    </Typography>
                    {installations.hasNextPage && (
                      <Button
                        variant="outlined"
                        disabled={installations.isFetchingNextPage}
                        onClick={() => void installations.fetchNextPage()}
                      >
                        Load {PAGE_SIZE} more
                      </Button>
                    )}
                  </Stack>
                </Stack>
              );
            }}
          </QueryState>
        )}
        <MutationError error={remove.error} />
        <Typography
          sx={{ fontSize: 12, lineHeight: 1.5, color: tokens.textTertiary, maxWidth: 820 }}
        >
          Installations register themselves the first time the desktop app starts, with the
          application ID. Move one to a private channel to give it builds the rest of the fleet does
          not get.
        </Typography>
      </PageBody>

      <Menu anchorEl={menu?.anchor} open={menu !== null} onClose={() => setMenu(null)}>
        <MenuItem
          onClick={() => {
            setMoving(menu?.installation ?? null);
            setMenu(null);
          }}
        >
          Move to channel…
        </MenuItem>
        <MenuItem
          onClick={() => {
            if (menu) {
              void navigator.clipboard?.writeText(menu.installation.id);
              toast('Installation ID copied');
            }
            setMenu(null);
          }}
        >
          Copy installation ID
        </MenuItem>
        <MenuItem
          sx={{ color: tokens.danger }}
          onClick={() => {
            setDeleting(menu?.installation ?? null);
            setMenu(null);
          }}
        >
          Delete…
        </MenuItem>
      </Menu>
      {moving && channels.data && (
        <MoveDialog
          appId={app.id}
          installation={moving}
          channels={channels.data.items}
          onClose={() => setMoving(null)}
          onMoved={(channel) => {
            toast(`${short(moving.id)} moved to ${channel.name}`);
            setMoving(null);
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        title={`Delete installation ${deleting ? short(deleting.id) : ''}?`}
        confirmLabel="Delete installation"
        cancelLabel="Keep"
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
        onClose={() => setDeleting(null)}
      >
        Its credential stops working and its record is removed. If the app starts again, it
        registers as a new installation on the channel it asks for or the default, so a private
        assignment is lost; while new installations are closed it cannot register and gets no
        updates.
      </ConfirmDialog>
    </>
  );
}

function EmptyState({ appId }: { appId: string }) {
  return (
    <Panel sx={{ px: 2.5, py: 2.5 }}>
      <Stack spacing={1.25} sx={{ maxWidth: 560 }}>
        <Typography sx={{ fontWeight: 600 }}>No installation has registered yet</Typography>
        <Typography sx={{ fontSize: 12, lineHeight: 1.5, color: tokens.textSecondary }}>
          Put the application ID into the SDK configuration of the desktop build. Each copy
          registers the first time it starts. The ID is public: it only lets installations register
          and ask for updates.
        </Typography>
        <Stack
          direction="row"
          spacing={1}
          sx={{
            alignItems: 'center',
            alignSelf: 'flex-start',
            bgcolor: tokens.surfaceSunken,
            pl: 1.5,
            pr: 0.75,
            py: '4px',
          }}
        >
          <Mono size={12}>{appId}</Mono>
          <CopyButton value={appId} label="Copy application ID" />
        </Stack>
      </Stack>
    </Panel>
  );
}

/** Moves one installation to another channel of the application. */
function MoveDialog({
  appId,
  installation,
  channels,
  onClose,
  onMoved,
}: {
  appId: string;
  installation: Installation;
  channels: Channel[];
  onClose: () => void;
  onMoved: (channel: Channel) => void;
}) {
  const [target, setTarget] = useState<string | null>(null);
  const distributions = useQueries({
    queries: channels.map((channel) => ({
      queryKey: ['distribution', channel.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/channels/${channel.id}/distribution`, ChannelDistributionSchema, signal),
    })),
  });
  const move = useApiMutation(
    (channel: Channel) =>
      api.patch(
        `/v1/installations/${installation.id}`,
        { channelId: channel.id },
        InstallationSchema,
      ),
    [['installations', appId]],
    () => {
      const channel = channels.find((item) => item.id === target);
      if (channel) onMoved(channel);
    },
  );
  const current = channels.find((channel) => channel.id === installation.channelId);
  const chosen = channels.find((channel) => channel.id === target);
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 560 } } }}>
      <DialogHeader
        title={`Move ${short(installation.id)} to another channel`}
        summary="It gets what the new channel offers at its next update check. The channel the app asks for only counts when it registers, so it stays where you put it."
      />
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Stack
            direction="row"
            spacing={1.25}
            sx={{ alignItems: 'center', px: 1.5, py: 1.25, bgcolor: tokens.surfaceSunken }}
          >
            <Monitor size={14} color={tokens.textSecondary} />
            <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
              {installation.platform} · {installation.arch} · {installation.packageType}, version{' '}
              {installation.currentVersion}, now on
            </Typography>
            <Mono size={12}>{current?.slug ?? '…'}</Mono>
          </Stack>
          <Stack spacing={1} role="radiogroup" aria-label="Move to">
            <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
              Move to
            </Typography>
            {channels.map((channel, index) => {
              const offer = offering(distributions[index]?.data);
              const isCurrent = channel.id === installation.channelId;
              const rollout = distributions[index]?.data?.activeRollout;
              return (
                <OptionCard
                  key={channel.id}
                  kind="radio"
                  checked={target === channel.id}
                  disabled={isCurrent}
                  title={`${channel.name} · ${channel.slug}`}
                  description={`${channel.visibility}${isCurrent ? ' · current' : ''} · Offers ${offer.primary}${rollout ? ', if it falls in the cohort' : ''}`}
                  onToggle={() => setTarget(channel.id)}
                />
              );
            })}
          </Stack>
          {chosen?.visibility === 'private' && (
            <Stack
              direction="row"
              spacing={1.25}
              sx={{ alignItems: 'flex-start', px: 1.5, py: 1.25, bgcolor: tokens.surfaceSunken }}
            >
              <Lock
                size={14}
                color={tokens.textSecondary}
                style={{ marginTop: 2, flexShrink: 0 }}
              />
              <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.textSecondary }}>
                {chosen.name} is private: only installations you move here follow it. It stays on{' '}
                {chosen.name} until you move it again or it is deleted and registers anew.
              </Typography>
            </Stack>
          )}
          <MutationError error={move.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={!chosen || move.isPending}
          onClick={() => chosen && move.mutate(chosen)}
        >
          Move installation
        </Button>
      </DialogActions>
    </Dialog>
  );
}

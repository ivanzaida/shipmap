import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  Menu,
  MenuItem,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import {
  ApplicationSchema,
  ChannelDistributionSchema,
  ChannelSchema,
  CreateChannelRequestSchema,
  DisplayNameSchema,
  pageSchema,
  type Channel,
  type ChannelDistribution,
  type Page,
} from '@shipmap/contracts';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { ApiRequestError, api } from '../../api/client';
import { MutationError, useApiMutation, useOptimisticMutation } from '../../components/mutation';
import { QueryState, formatBps } from '../../components/status';
import { useToast } from '../../components/toast';
import { Field, Mono, Panel, StatusBadge, formatDay } from '../../components/ui';
import { tokens } from '../../theme';
import {
  DialogHeader,
  OptionCard,
  RowMenuButton,
  SettingsSection,
  TwoLine,
  settingsTableSx,
} from './parts';

const ChannelPage = pageSchema(ChannelSchema);

/** "Internal QA" → "internal-qa", within the slug rules. */
const suggestSlug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 63)
    .replace(/-+$/, '');

function offering(distribution: ChannelDistribution | undefined): {
  primary: string;
  secondary: string;
} {
  if (!distribution) {
    return { primary: '…', secondary: '' };
  }
  const { baseline, activeRollout } = distribution;
  if (activeRollout) {
    const paused = activeRollout.status === 'paused' ? ' · paused' : '';
    return {
      primary: `Rollout of ${activeRollout.version} · ${formatBps(activeRollout.percentageBps)}${paused}`,
      secondary: baseline ? `others get baseline ${baseline.version}` : 'no baseline yet',
    };
  }
  if (baseline) {
    return { primary: `Baseline ${baseline.version}`, secondary: 'no rollout in progress' };
  }
  return { primary: 'Nothing', secondary: 'installations here are not offered updates' };
}

export function ChannelSettings({
  appId,
  appName,
  canManage,
  onOpenChannels,
}: {
  appId: string;
  appName: string;
  canManage: boolean;
  onOpenChannels: () => void;
}) {
  const toast = useToast();
  const channels = useQuery({
    queryKey: ['channels', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/channels?limit=100`, ChannelPage, signal),
  });
  const application = useQuery({
    queryKey: ['application', appId],
    queryFn: ({ signal }) => api.get(`/v1/applications/${appId}`, ApplicationSchema, signal),
  });
  const distributions = useQueries({
    queries: (channels.data?.items ?? []).map((channel) => ({
      queryKey: ['distribution', channel.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/channels/${channel.id}/distribution`, ChannelDistributionSchema, signal),
    })),
  });
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<Channel | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; channel: Channel } | null>(null);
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
    <SettingsSection
      title="Channels"
      help="Each installation follows one channel. Public channels can be chosen by the app through the SDK; private ones only by assigning installations on the Installations page. Channels cannot be deleted."
      action={
        canManage && (
          <Button variant="contained" startIcon={<Plus />} onClick={() => setCreating(true)}>
            New channel
          </Button>
        )
      }
    >
      <QueryState query={channels}>
        {(page) => (
          <Panel>
            <Table sx={settingsTableSx}>
              <TableHead>
                <TableRow>
                  <TableCell>Channel</TableCell>
                  <TableCell sx={{ width: 200 }}>Visibility</TableCell>
                  <TableCell sx={{ width: 340 }}>Offering now</TableCell>
                  <TableCell sx={{ width: 130 }}>Created</TableCell>
                  <TableCell sx={{ width: 52 }} />
                </TableRow>
              </TableHead>
              <TableBody>
                {page.items.map((channel, index) => {
                  const offer = offering(distributions[index]?.data);
                  return (
                    <TableRow key={channel.id} sx={{ height: 62 }}>
                      <TableCell>
                        <TwoLine
                          strong
                          primary={
                            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                              <span>{channel.name}</span>
                              {application.data?.defaultChannelId === channel.id && (
                                <StatusBadge tone="accent" label="default" />
                              )}
                            </Stack>
                          }
                          secondary={
                            <Mono size={11} color={tokens.textTertiary}>
                              {channel.slug}
                            </Mono>
                          }
                        />
                      </TableCell>
                      <TableCell>
                        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                          <Switch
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
                          <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                            {channel.visibility}
                          </Typography>
                        </Stack>
                      </TableCell>
                      <TableCell>
                        <TwoLine primary={offer.primary} secondary={offer.secondary} />
                      </TableCell>
                      <TableCell sx={{ color: tokens.textSecondary, fontSize: 12 }}>
                        {formatDay(channel.createdAt)}
                      </TableCell>
                      <TableCell align="right">
                        <RowMenuButton
                          label={`Actions for ${channel.name}`}
                          onOpen={(anchor) => setMenu({ anchor, channel })}
                        />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </Panel>
        )}
      </QueryState>
      <MutationError error={toggle.error} />
      <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
        Rollouts and baselines are managed on Channels. A channel&apos;s slug is fixed; its name and
        visibility can change.
      </Typography>

      <Menu anchorEl={menu?.anchor} open={menu !== null} onClose={() => setMenu(null)}>
        {menu && canManage && (
          <MenuItem
            onClick={() => {
              setRenaming(menu.channel);
              setMenu(null);
            }}
          >
            Rename…
          </MenuItem>
        )}
        <MenuItem
          onClick={() => {
            setMenu(null);
            onOpenChannels();
          }}
        >
          Open on Channels
        </MenuItem>
      </Menu>
      {creating && (
        <NewChannelDialog
          appId={appId}
          appName={appName}
          onClose={() => setCreating(false)}
          onCreated={(channel) => {
            setCreating(false);
            toast(`Channel ${channel.name} created`);
          }}
        />
      )}
      {renaming && <RenameChannelDialog channel={renaming} onClose={() => setRenaming(null)} />}
    </SettingsSection>
  );
}

function NewChannelDialog({
  appId,
  appName,
  onClose,
  onCreated,
}: {
  appId: string;
  appName: string;
  onClose: () => void;
  onCreated: (channel: Channel) => void;
}) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<Channel['visibility']>('private');
  const effectiveSlug = slug ?? suggestSlug(name);
  const parsed = CreateChannelRequestSchema.safeParse({ name, slug: effectiveSlug, visibility });
  const create = useApiMutation(
    () => {
      if (!parsed.success) {
        throw new Error('Check the name and slug.');
      }
      return api.post(`/v1/applications/${appId}/channels`, parsed.data, ChannelSchema);
    },
    [['channels', appId]],
    onCreated,
  );
  const slugTaken = create.error instanceof ApiRequestError && create.error.code === 'slug_taken';
  const slugInvalid =
    effectiveSlug !== '' &&
    !parsed.success &&
    parsed.error.issues.some((issue) => issue.path[0] === 'slug');
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 520 } } }}>
      <DialogHeader
        title="New channel"
        summary={`A separate update track inside ${appName}, e.g. beta or internal QA. It starts with no baseline and offers nothing until a rollout starts.`}
      />
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Field
            label="Name"
            value={name}
            placeholder="Internal QA"
            autoFocus
            onChange={(event) => {
              setName(event.target.value);
              create.reset();
            }}
          />
          <Field
            label="Slug"
            value={effectiveSlug}
            onChange={(event) => {
              setSlug(event.target.value);
              create.reset();
            }}
            error={
              slugTaken
                ? `Channel slug ${effectiveSlug} is already in use.`
                : slugInvalid
                  ? 'Use 2–63 lowercase letters, digits and hyphens.'
                  : null
            }
            help="Suggested from the name; lowercase letters, digits and hyphens. It cannot change later."
            slotProps={{ htmlInput: { style: { fontFamily: tokens.fontData } } }}
          />
          <Stack spacing={1} role="radiogroup" aria-label="Visibility">
            <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
              Visibility
            </Typography>
            <OptionCard
              kind="radio"
              checked={visibility === 'private'}
              title="Private"
              description="Only installations you assign on the Installations page follow it."
              onToggle={() => setVisibility('private')}
            />
            <OptionCard
              kind="radio"
              checked={visibility === 'public'}
              title="Public"
              description="Any installation can switch to it through the SDK, e.g. an opt-in beta."
              onToggle={() => setVisibility('public')}
            />
          </Stack>
          {!slugTaken && <MutationError error={create.error} />}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={!parsed.success || create.isPending}
          onClick={() => create.mutate(undefined)}
        >
          Create channel
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function RenameChannelDialog({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const [name, setName] = useState(channel.name);
  const parsed = DisplayNameSchema.safeParse(name);
  const rename = useApiMutation(
    (next: string) => api.patch(`/v1/channels/${channel.id}`, { name: next }, ChannelSchema),
    [['channels', channel.applicationId]],
    onClose,
  );
  const next = parsed.success && parsed.data !== channel.name ? parsed.data : null;
  const submit = () => {
    if (next !== null && !rename.isPending) rename.mutate(next);
  };
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 460 } } }}>
      <DialogHeader
        title={`Rename ${channel.name}`}
        summary={`Changes only the display name. The slug ${channel.slug} stays, so installations and the SDK are not affected.`}
      />
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Field
            label="Name"
            value={name}
            autoFocus
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submit();
            }}
          />
          <MutationError error={rename.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="contained" disabled={next === null || rename.isPending} onClick={submit}>
          Rename
        </Button>
      </DialogActions>
    </Dialog>
  );
}

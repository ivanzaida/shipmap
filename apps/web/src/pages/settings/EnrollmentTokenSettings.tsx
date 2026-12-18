import {
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  Divider,
  FormControlLabel,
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
  ChannelSchema,
  CreateEnrollmentTokenRequestSchema,
  CreateEnrollmentTokenResponseSchema,
  EnrollmentTokenSchema,
  MemberSchema,
  pageSchema,
  type Channel,
  type CreateEnrollmentTokenResponse,
  type EnrollmentToken,
  type EnrollmentTokenStatusName,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { Lock, Plus, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { ApiRequestError, api } from '../../api/client';
import { ConfirmDialog, MutationError, useApiMutation } from '../../components/mutation';
import { QueryState } from '../../components/status';
import { useToast } from '../../components/toast';
import { Field, Mono, Panel, Segmented, StatusBadge, formatDay } from '../../components/ui';
import { tokens } from '../../theme';
import {
  CodeBlock,
  DialogHeader,
  RowMenuButton,
  SecretBox,
  SettingsSection,
  TwoLine,
  dayMonth,
  dayMonthTime,
  daysUntil,
  settingsTableSx,
} from './parts';

const TokenPage = pageSchema(EnrollmentTokenSchema);
const ChannelPage = pageSchema(ChannelSchema);
const MemberPage = pageSchema(MemberSchema);

type Expiry = '7' | '30' | '90' | '365' | 'never';
const EXPIRIES: { value: Expiry; label: string }[] = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '1 year' },
  { value: 'never', label: 'Never' },
];
const MAX_USES = 1_000_000;

const STATUS: Record<
  EnrollmentTokenStatusName,
  { tone: 'success' | 'neutral' | 'danger'; label: string }
> = {
  active: { tone: 'success', label: 'active' },
  used_up: { tone: 'neutral', label: 'used up' },
  expired: { tone: 'neutral', label: 'expired' },
  revoked: { tone: 'danger', label: 'revoked' },
};

const inDays = (days: number) =>
  days <= 0 ? 'expired' : `in ${days} ${days === 1 ? 'day' : 'days'}`;

const APP_CODE = [
  'let mut config = ShipmapConfig::new(endpoint, app_id, version, target, keys, data_dir);',
  'config.enrollment_token = Some(EnrollmentToken::new("sme_…"));   // used once, at registration',
  '// Installations already registered keep their channel; the token is ignored for them.',
];

/**
 * Enrollment tokens (ADR 0016) on Settings · Channels: owners and admins
 * create, list and revoke tokens that put new installations straight into a
 * private channel.
 */
export function EnrollmentTokenSettings({
  appId,
  orgId,
  onShowInstallations,
}: {
  appId: string;
  orgId: string;
  onShowInstallations: (token: EnrollmentToken) => void;
}) {
  const toast = useToast();
  const tokensQuery = useQuery({
    queryKey: ['enrollment-tokens', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/enrollment-tokens?limit=100`, TokenPage, signal),
  });
  const channels = useQuery({
    queryKey: ['channels', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/channels?limit=100`, ChannelPage, signal),
  });
  const application = useQuery({
    queryKey: ['application', appId],
    queryFn: ({ signal }) => api.get(`/v1/applications/${appId}`, ApplicationSchema, signal),
  });
  const members = useQuery({
    queryKey: ['members', orgId],
    retry: false,
    queryFn: ({ signal }) =>
      api.get(`/v1/organizations/${orgId}/members?limit=100`, MemberPage, signal),
  });
  const channelById = new Map(channels.data?.items.map((channel) => [channel.id, channel]) ?? []);
  const privateChannels = (channels.data?.items ?? []).filter(
    (channel) => channel.visibility === 'private',
  );
  const emailOf = (userId: string) =>
    members.data?.items.find((member) => member.userId === userId)?.email;

  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreateEnrollmentTokenResponse | null>(null);
  const [revoking, setRevoking] = useState<EnrollmentToken | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; token: EnrollmentToken } | null>(null);
  const revoke = useApiMutation(
    (id: string) => api.post(`/v1/enrollment-tokens/${id}/revoke`, {}, EnrollmentTokenSchema),
    [['enrollment-tokens', appId]],
    (token) => {
      setRevoking(null);
      toast(`${token.name} revoked`);
    },
  );
  const noPrivateChannel = channels.isSuccess && privateChannels.length === 0;

  return (
    <SettingsSection
      title="Enrollment tokens"
      help="A token puts a new installation straight into a private channel at its first start, for testers and pilot customers. It does nothing else: it cannot pick another channel, skip closed registration or act as an installation's credential."
      action={
        <Button
          variant="contained"
          startIcon={<Plus />}
          disabled={noPrivateChannel}
          onClick={() => setCreating(true)}
        >
          New token
        </Button>
      }
    >
      {application.data?.registrationEnabled === false && (
        <Stack
          direction="row"
          spacing={1.25}
          sx={{ alignItems: 'center', px: 1.5, py: 1.25, bgcolor: tokens.warningSoft }}
        >
          <TriangleAlert size={14} color={tokens.warning} style={{ flexShrink: 0 }} />
          <Typography sx={{ fontSize: 12, color: tokens.ink }}>
            New installations are turned off for {application.data.name}, so tokens can&apos;t
            enroll anyone until registration is on again.
          </Typography>
        </Stack>
      )}
      <QueryState query={tokensQuery}>
        {(page) => (
          <Panel>
            {page.items.length === 0 ? (
              <Stack spacing={0.5} sx={{ px: 2.5, py: 2.5 }}>
                <Typography sx={{ fontSize: 13, fontWeight: 600 }}>
                  {noPrivateChannel
                    ? 'Enrollment tokens need a private channel'
                    : 'No enrollment tokens yet'}
                </Typography>
                <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                  {noPrivateChannel
                    ? 'Switch a channel to private above, or create one, to give testers a token.'
                    : 'Create one for each group of testers, with a use limit and an expiry.'}
                </Typography>
              </Stack>
            ) : (
              <Table sx={settingsTableSx}>
                <TableHead>
                  <TableRow>
                    <TableCell>Token</TableCell>
                    <TableCell sx={{ width: 170 }}>Channel</TableCell>
                    <TableCell sx={{ width: 130 }}>Uses</TableCell>
                    <TableCell sx={{ width: 140 }}>Expires</TableCell>
                    <TableCell sx={{ width: 140 }}>Last used</TableCell>
                    <TableCell sx={{ width: 110 }}>Status</TableCell>
                    <TableCell sx={{ width: 52 }} />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {page.items.map((token) => {
                    const creator = emailOf(token.createdByUserId);
                    const status = STATUS[token.status];
                    return (
                      <TableRow key={token.id} sx={{ height: 62 }}>
                        <TableCell>
                          <TwoLine
                            strong
                            primary={
                              <Box
                                component="span"
                                sx={{
                                  color:
                                    token.status === 'active' ? tokens.ink : tokens.textSecondary,
                                }}
                              >
                                {token.name}
                              </Box>
                            }
                            secondary={`created ${dayMonth(token.createdAt)}${creator ? ` by ${creator}` : ''}`}
                          />
                        </TableCell>
                        <TableCell>
                          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
                            <Lock size={12} color={tokens.textTertiary} />
                            <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                              {channelById.get(token.channelId)?.name ?? '…'}
                            </Typography>
                          </Stack>
                        </TableCell>
                        <TableCell>
                          <TwoLine
                            primary={
                              <Mono size={12} color={tokens.textSecondary}>
                                {token.maxUses === null
                                  ? token.useCount
                                  : `${token.useCount} / ${token.maxUses}`}
                              </Mono>
                            }
                            secondary={
                              token.maxUses === null
                                ? 'no limit'
                                : token.status === 'active'
                                  ? `uses left: ${token.maxUses - token.useCount}`
                                  : undefined
                            }
                          />
                        </TableCell>
                        <TableCell>
                          {token.expiresAt === null ? (
                            <Mono size={12} color={tokens.textSecondary}>
                              never
                            </Mono>
                          ) : (
                            <TwoLine
                              primary={<Mono size={12}>{formatDay(token.expiresAt)}</Mono>}
                              secondary={
                                token.status === 'revoked' && daysUntil(token.expiresAt) > 0
                                  ? undefined
                                  : inDays(daysUntil(token.expiresAt))
                              }
                            />
                          )}
                        </TableCell>
                        <TableCell>
                          <Mono size={12} color={tokens.textSecondary}>
                            {token.lastUsedAt ? dayMonthTime(token.lastUsedAt) : '—'}
                          </Mono>
                        </TableCell>
                        <TableCell>
                          <StatusBadge tone={status.tone} label={status.label} />
                        </TableCell>
                        <TableCell align="right">
                          <RowMenuButton
                            label={`Actions for ${token.name}`}
                            onOpen={(anchor) => setMenu({ anchor, token })}
                          />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </Panel>
        )}
      </QueryState>
      <MutationError error={revoke.error} />
      <Panel sx={{ px: 2.5, py: 2.25 }}>
        <Stack spacing={1.25}>
          <Typography sx={{ fontSize: 13, fontWeight: 600 }}>Use it in the app</Typography>
          <CodeBlock lines={APP_CODE} />
        </Stack>
      </Panel>

      <Menu anchorEl={menu?.anchor} open={menu !== null} onClose={() => setMenu(null)}>
        <MenuItem
          onClick={() => {
            if (menu) onShowInstallations(menu.token);
            setMenu(null);
          }}
        >
          Show installations
        </MenuItem>
        {menu?.token.status === 'active' && <Divider />}
        {menu?.token.status === 'active' && (
          <MenuItem
            sx={{ color: tokens.danger }}
            onClick={() => {
              setRevoking(menu.token);
              setMenu(null);
            }}
          >
            Revoke token…
          </MenuItem>
        )}
      </Menu>
      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke ${revoking?.name ?? ''}?`}
        confirmLabel="Revoke token"
        cancelLabel="Keep"
        busy={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        onClose={() => setRevoking(null)}
      >
        New installations can no longer use it.{' '}
        {revoking && revoking.useCount > 0
          ? `The ${revoking.useCount} ${revoking.useCount === 1 ? 'installation' : 'installations'} it enrolled stay in ${channelById.get(revoking.channelId)?.name ?? 'their channel'}; move or delete them on Installations.`
          : 'It has not enrolled anyone yet.'}
      </ConfirmDialog>
      {creating && (
        <CreateTokenDialog
          privateChannels={privateChannels}
          onClose={() => setCreating(false)}
          onCreated={(result) => {
            setCreating(false);
            setCreated(result);
          }}
          appId={appId}
        />
      )}
      {created && (
        <TokenSecretDialog
          created={created}
          channel={channelById.get(created.enrollmentToken.channelId)}
          onClose={() => {
            toast(`${created.enrollmentToken.name} was created. Its token is not shown again.`);
            setCreated(null);
          }}
        />
      )}
    </SettingsSection>
  );
}

function CreateTokenDialog({
  appId,
  privateChannels,
  onClose,
  onCreated,
}: {
  appId: string;
  privateChannels: Channel[];
  onClose: () => void;
  onCreated: (result: CreateEnrollmentTokenResponse) => void;
}) {
  const [name, setName] = useState('');
  const [channelId, setChannelId] = useState(privateChannels[0]?.id ?? '');
  const [expiry, setExpiry] = useState<Expiry>('30');
  const [limitText, setLimitText] = useState('25');
  const [noLimit, setNoLimit] = useState(false);
  const limit = Number(limitText);
  const limitValid = noLimit || (/^\d+$/.test(limitText) && limit >= 1 && limit <= MAX_USES);
  const parsed = CreateEnrollmentTokenRequestSchema.safeParse({
    name,
    ...(expiry === 'never' ? {} : { expiresInDays: Number(expiry) }),
    ...(noLimit ? {} : { maxUses: limit }),
  });
  const create = useApiMutation(
    () => {
      if (!parsed.success || !channelId) {
        throw new Error('Name the token and pick a private channel.');
      }
      return api.post(
        `/v1/channels/${channelId}/enrollment-tokens`,
        parsed.data,
        CreateEnrollmentTokenResponseSchema,
      );
    },
    [['enrollment-tokens', appId]],
    onCreated,
  );
  const wentPublic =
    create.error instanceof ApiRequestError && create.error.code === 'channel_not_private';
  const ends =
    expiry === 'never'
      ? 'It never expires.'
      : `Ends on ${formatDay(new Date(Date.now() + Number(expiry) * 86_400_000).toISOString())}.`;
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 560 } } }}>
      <DialogHeader
        title="New enrollment token"
        summary="New installations that start with this token join the private channel you pick. The token is shown once."
      />
      <DialogContent>
        <Stack spacing={2.25} sx={{ pt: 1 }}>
          <Field
            label="Name · who or what it is for"
            value={name}
            placeholder="Pilot · Lviv office"
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <Stack spacing={0.75}>
            <Field
              label="Private channel"
              select
              value={channelId}
              onChange={(event) => {
                setChannelId(event.target.value);
                create.reset();
              }}
              error={wentPublic ? 'This channel is public now; pick a private one.' : null}
              help="Only private channels are listed: anyone can already join a public one."
            >
              {privateChannels.map((channel) => (
                <MenuItem key={channel.id} value={channel.id}>
                  <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                    <Lock size={13} color={tokens.textTertiary} />
                    <span>{channel.name}</span>
                    <Mono size={12} color={tokens.textTertiary}>
                      {channel.slug}
                    </Mono>
                  </Stack>
                </MenuItem>
              ))}
            </Field>
          </Stack>
          <Stack spacing={0.75}>
            <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
              Expires
            </Typography>
            <Box sx={{ alignSelf: 'flex-start' }}>
              <Segmented label="Expires" options={EXPIRIES} value={expiry} onChange={setExpiry} />
            </Box>
            <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
              {ends} Installations it enrolled stay in the channel after that.
            </Typography>
          </Stack>
          <Stack spacing={0.75}>
            <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
              Use limit
            </Typography>
            <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
              <TextField
                size="small"
                hiddenLabel
                value={noLimit ? '' : limitText}
                disabled={noLimit}
                error={!limitValid}
                onChange={(event) => setLimitText(event.target.value.trim())}
                sx={{ width: 120 }}
                slotProps={{
                  htmlInput: {
                    'aria-label': 'Use limit',
                    inputMode: 'numeric',
                    style: { fontFamily: tokens.fontData },
                  },
                }}
              />
              <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                new installations
              </Typography>
              <FormControlLabel
                control={
                  <Checkbox
                    size="small"
                    checked={noLimit}
                    onChange={(event) => setNoLimit(event.target.checked)}
                  />
                }
                label={<Typography sx={{ fontSize: 12 }}>No limit</Typography>}
              />
            </Stack>
            {!limitValid && (
              <Typography sx={{ fontSize: 11, color: tokens.danger }}>
                Between 1 and 1,000,000, or tick No limit.
              </Typography>
            )}
          </Stack>
          <Stack
            direction="row"
            spacing={1.25}
            sx={{ alignItems: 'flex-start', px: 1.5, py: 1.25, bgcolor: tokens.warningSoft }}
          >
            <TriangleAlert
              size={14}
              color={tokens.warning}
              style={{ flexShrink: 0, marginTop: 2 }}
            />
            <Typography sx={{ fontSize: 12, color: tokens.warning }}>
              A token built into an app you hand out can be read from it. Prefer a use limit and an
              expiry, or one token per tester; revoke it if it spreads.
            </Typography>
          </Stack>
          {!wentPublic && <MutationError error={create.error} />}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={!parsed.success || !limitValid || !channelId || create.isPending}
          onClick={() => create.mutate(undefined)}
        >
          Create token
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** The new token, shown exactly once. */
function TokenSecretDialog({
  created,
  channel,
  onClose,
}: {
  created: CreateEnrollmentTokenResponse;
  channel: Channel | undefined;
  onClose: () => void;
}) {
  const { enrollmentToken: token } = created;
  const limits = [
    token.maxUses === null
      ? 'any number of new installations'
      : `up to ${token.maxUses} new ${token.maxUses === 1 ? 'installation' : 'installations'}`,
    token.expiresAt === null ? 'with no expiry' : `until ${formatDay(token.expiresAt)}`,
  ].join(' ');
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 600 } } }}>
      <DialogHeader
        title="Copy the token now"
        summary={`${token.name} was created for ${channel?.name ?? 'the channel'}: ${limits}. The token is shown only now.`}
      />
      <DialogContent>
        <Stack spacing={2.25} sx={{ pt: 1 }}>
          <SecretBox value={created.token} />
          <Stack spacing={1}>
            <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.textSecondary }}>
              Where it goes
            </Typography>
            <CodeBlock
              lines={[
                'config.enrollment_token = Some(EnrollmentToken::new(token));',
                "// read it from the tester's config file or installer,",
                '// not from source control',
              ]}
            />
            <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.textSecondary }}>
              The SDK sends it once, when the installation registers, and never logs it. An
              installation that already registered keeps its channel; move it on Installations
              instead.
            </Typography>
          </Stack>
          <Stack
            direction="row"
            spacing={1.25}
            sx={{ alignItems: 'center', px: 1.5, py: 1.25, bgcolor: tokens.warningSoft }}
          >
            <TriangleAlert size={14} color={tokens.warning} style={{ flexShrink: 0 }} />
            <Typography sx={{ fontSize: 12, color: tokens.warning }}>
              Shipmap keeps only a hash. If it is lost, create a new token; if it leaks, revoke it.
            </Typography>
          </Stack>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="contained" onClick={onClose}>
          I have copied it
        </Button>
      </DialogActions>
    </Dialog>
  );
}

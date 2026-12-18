import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  Divider,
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
  AdminPasswordResetResponseSchema,
  AdminUserSchema,
  AdminUserSummarySchema,
  DisableUserResponseSchema,
  SoleOwnerDetailsSchema,
  pageSchema,
  type AccountStatus,
  type AdminPasswordResetResponse,
  type AdminUserSummary,
} from '@shipmap/contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import {
  KeyRound,
  Lock,
  MailCheck,
  LogOut,
  Search,
  ShieldCheck,
  ShieldOff,
  UserCheck,
  UserRound,
  UserX,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { ApiRequestError, api, isForbidden } from '../api/client';
import { ConfirmDialog, MutationError, useApiMutation } from '../components/mutation';
import { QueryState } from '../components/status';
import { useToast } from '../components/toast';
import {
  Mono,
  PageBody,
  PageHeader,
  Panel,
  Segmented,
  StatusBadge,
  initials,
} from '../components/ui';
import { tokens } from '../theme';
import {
  DialogHeader,
  RowMenuButton,
  SecretBox,
  SettingsSection,
  Steps,
  dayMonthTime,
  settingsTableSx,
} from './settings/parts';

const UserPage = pageSchema(AdminUserSummarySchema);
const PAGE_SIZE = 50;

type Filter = 'all' | AccountStatus | 'admins';
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'pending', label: 'Pending' },
  { value: 'disabled', label: 'Disabled' },
  { value: 'admins', label: 'Administrators' },
];
const STATUS_TONE = { active: 'success', pending: 'warning', disabled: 'danger' } as const;

const nameOf = (user: AdminUserSummary) => user.displayName || user.email;

/** Each membership as "organization · role". */
const membershipLine = (user: AdminUserSummary) =>
  user.memberships.map((m) => `${m.organizationName} · ${m.role}`);

type Action =
  | { kind: 'disable'; user: AdminUserSummary }
  | { kind: 'reset'; user: AdminUserSummary }
  | { kind: 'grant'; user: AdminUserSummary }
  | { kind: 'revoke'; user: AdminUserSummary }
  | { kind: 'verify'; user: AdminUserSummary };

/**
 * Administration · Users (ADR 0018): every account on the instance, for
 * instance administrators. The API refuses every route to anyone else.
 */
export function AdminPage({
  currentUserId,
  onOpenAccount,
}: {
  currentUserId: string;
  onOpenAccount: () => void;
}) {
  const toast = useToast();
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [menu, setMenu] = useState<{ anchor: HTMLElement; user: AdminUserSummary } | null>(null);
  const [action, setAction] = useState<Action | null>(null);

  // Typing waits a moment before reloading the list.
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (search) params.set('q', search);
  if (filter === 'admins') params.set('instanceAdmin', 'true');
  else if (filter !== 'all') params.set('status', filter);
  const query = params.toString();
  const users = useInfiniteQuery({
    queryKey: ['admin-users', query],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        `/v1/admin/users?${query}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
        UserPage,
        signal,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });

  const enable = useApiMutation(
    (user: AdminUserSummary) => api.post(`/v1/admin/users/${user.id}/enable`, {}, AdminUserSchema),
    [['admin-users']],
    (user) => toast(`${user.displayName || user.email}'s account was enabled.`),
  );
  const close = () => setAction(null);
  const filtered = search !== '' || filter !== 'all';

  if (isForbidden(users.error)) {
    return (
      <>
        <PageHeader breadcrumb="Shipmap instance" title="Administration" />
        <PageBody>
          <Panel sx={{ px: 2.5, py: 2.5 }}>
            <Typography sx={{ fontSize: 13, fontWeight: 600 }}>
              This page is for instance administrators
            </Typography>
            <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
              Ask an administrator of this Shipmap instance if you need an account changed.
            </Typography>
          </Panel>
        </PageBody>
      </>
    );
  }

  return (
    <>
      <PageHeader breadcrumb="Shipmap instance" title="Administration" />
      <PageBody gap={28}>
        <SettingsSection
          title="Users"
          help="Every account on this Shipmap instance. People join through an organization's Members tab; here you can disable an account, give someone a password reset link, or make another person an administrator."
        >
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
            <TextField
              size="small"
              hiddenLabel
              placeholder="Search by email"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              sx={{ width: 280 }}
              slotProps={{
                htmlInput: { 'aria-label': 'Search by email', maxLength: 254 },
                input: {
                  startAdornment: (
                    <Search size={14} color={tokens.textTertiary} style={{ marginRight: 8 }} />
                  ),
                },
              }}
            />
            <Segmented label="Show" options={FILTERS} value={filter} onChange={setFilter} />
          </Stack>
          <Stack direction="row" spacing={3} sx={{ alignItems: 'flex-start' }}>
            <Box sx={{ flexGrow: 1, minWidth: 0 }}>
              <QueryState query={users}>
                {(data) => {
                  const items = data.pages.flatMap((page) => page.items);
                  if (items.length === 0) {
                    return (
                      <Panel sx={{ px: 2.5, py: 2.5 }}>
                        <Stack spacing={1} sx={{ alignItems: 'flex-start' }}>
                          <Typography sx={{ fontSize: 13, fontWeight: 600 }}>
                            {search ? `No accounts match “${search}”` : 'No accounts here'}
                          </Typography>
                          {filtered && (
                            <Button
                              variant="outlined"
                              onClick={() => {
                                setSearchInput('');
                                setSearch('');
                                setFilter('all');
                              }}
                            >
                              Clear search
                            </Button>
                          )}
                        </Stack>
                      </Panel>
                    );
                  }
                  return (
                    <Stack spacing={2}>
                      <Panel>
                        <Table sx={settingsTableSx}>
                          <TableHead>
                            <TableRow>
                              <TableCell>User</TableCell>
                              <TableCell sx={{ width: 190 }}>Organizations</TableCell>
                              <TableCell sx={{ width: 110 }}>Status</TableCell>
                              <TableCell sx={{ width: 160 }}>Last sign-in</TableCell>
                              <TableCell sx={{ width: 52 }} />
                            </TableRow>
                          </TableHead>
                          <TableBody>
                            {items.map((user) => (
                              <UserRow
                                key={user.id}
                                user={user}
                                you={user.id === currentUserId}
                                onMenu={(anchor) => setMenu({ anchor, user })}
                              />
                            ))}
                          </TableBody>
                        </Table>
                      </Panel>
                      {users.hasNextPage && (
                        <Button
                          variant="outlined"
                          sx={{ alignSelf: 'flex-start' }}
                          disabled={users.isFetchingNextPage}
                          onClick={() => void users.fetchNextPage()}
                        >
                          Load {PAGE_SIZE} more
                        </Button>
                      )}
                    </Stack>
                  );
                }}
              </QueryState>
              <MutationError error={enable.error} />
            </Box>
            <AdminGuide />
          </Stack>
        </SettingsSection>
      </PageBody>

      <Menu anchorEl={menu?.anchor} open={menu !== null} onClose={() => setMenu(null)}>
        {menu &&
          rowMenu(menu.user, menu.user.id === currentUserId).map((item, index) =>
            item === 'divider' ? (
              <Divider key={`divider-${index}`} />
            ) : (
              <MenuItem
                key={item.label}
                sx={{ gap: 1.25, color: item.danger ? tokens.danger : undefined }}
                onClick={() => {
                  const user = menu.user;
                  setMenu(null);
                  if (item.do === 'account') onOpenAccount();
                  else if (item.do === 'enable') enable.mutate(user);
                  else setAction({ kind: item.do, user });
                }}
              >
                <item.icon size={14} color={item.danger ? tokens.danger : tokens.textSecondary} />
                {item.label}
              </MenuItem>
            ),
          )}
      </Menu>

      {action?.kind === 'disable' && (
        <DisableDialog
          user={action.user}
          onClose={close}
          onDone={(message) => {
            close();
            toast(message);
          }}
        />
      )}
      {action?.kind === 'reset' && <ResetLinkDialog user={action.user} onClose={close} />}
      {action?.kind === 'verify' && (
        <VerifyEmailDialog
          user={action.user}
          onClose={close}
          onDone={(message) => {
            close();
            toast(message);
          }}
        />
      )}
      {(action?.kind === 'grant' || action?.kind === 'revoke') && (
        <AdminFlagDialog
          user={action.user}
          grant={action.kind === 'grant'}
          onClose={close}
          onDone={(message) => {
            close();
            toast(message);
          }}
        />
      )}
    </>
  );
}

type MenuEntry =
  | 'divider'
  | {
      label: string;
      icon: LucideIcon;
      danger?: boolean;
      do: 'account' | 'enable' | 'disable' | 'reset' | 'grant' | 'revoke' | 'verify';
    };

/** What the row menu offers for an account (see the design's states). */
function rowMenu(user: AdminUserSummary, you: boolean): MenuEntry[] {
  if (you) {
    return [{ label: 'Your account', icon: UserRound, do: 'account' }];
  }
  if (user.status === 'disabled') {
    return [{ label: 'Enable account', icon: UserCheck, do: 'enable' }];
  }
  const entries: MenuEntry[] = [];
  if (user.status === 'active') {
    entries.push({ label: 'Create password reset link…', icon: KeyRound, do: 'reset' });
    if (!user.emailVerified) {
      entries.push({ label: 'Confirm email…', icon: MailCheck, do: 'verify' });
    }
    entries.push(
      user.instanceAdmin
        ? { label: 'Remove administrator…', icon: ShieldOff, do: 'revoke' }
        : { label: 'Make administrator…', icon: ShieldCheck, do: 'grant' },
    );
    entries.push('divider');
  }
  entries.push({ label: 'Disable account…', icon: UserX, danger: true, do: 'disable' });
  return entries;
}

function UserRow({
  user,
  you,
  onMenu,
}: {
  user: AdminUserSummary;
  you: boolean;
  onMenu: (anchor: HTMLElement) => void;
}) {
  const disabled = user.status === 'disabled';
  return (
    <TableRow sx={{ height: 64 }}>
      <TableCell>
        <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center', minWidth: 0 }}>
          <Box
            sx={{
              width: 32,
              height: 32,
              flexShrink: 0,
              bgcolor: disabled ? tokens.borderStrong : tokens.ink,
              color: '#FFFFFF',
              fontSize: 12,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            {initials(nameOf(user))}
          </Box>
          <Stack spacing={0.25} sx={{ minWidth: 0 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
              <Typography
                sx={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: disabled ? tokens.textSecondary : tokens.ink,
                }}
              >
                {nameOf(user)}
              </Typography>
              {you && (
                <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>you</Typography>
              )}
              {user.instanceAdmin && (
                <Stack
                  direction="row"
                  spacing={0.5}
                  sx={{ alignItems: 'center', px: 0.75, py: '2px', bgcolor: tokens.accentSoft }}
                >
                  <ShieldCheck size={11} color={tokens.accent} />
                  <Typography sx={{ fontSize: 10, fontWeight: 600, color: tokens.accent }}>
                    admin
                  </Typography>
                </Stack>
              )}
            </Stack>
            <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
              <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                {user.email}
              </Typography>
              {user.status === 'active' && !user.emailVerified && (
                <Typography sx={{ fontSize: 11, color: tokens.warning }}>unconfirmed</Typography>
              )}
            </Stack>
          </Stack>
        </Stack>
      </TableCell>
      <TableCell>
        <Stack spacing={0.25}>
          {membershipLine(user).map((line) => (
            <Typography key={line} sx={{ fontSize: 12, color: tokens.textSecondary }}>
              {line}
            </Typography>
          ))}
          {user.memberships.length === 0 && (
            <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>none</Typography>
          )}
        </Stack>
      </TableCell>
      <TableCell>
        <StatusBadge tone={STATUS_TONE[user.status]} label={user.status} />
      </TableCell>
      <TableCell>
        <Mono size={12} color={user.lastSignInAt ? tokens.textSecondary : tokens.textTertiary}>
          {user.lastSignInAt ? dayMonthTime(user.lastSignInAt) : 'never'}
        </Mono>
      </TableCell>
      <TableCell align="right">
        <RowMenuButton label={`Actions for ${user.email}`} onOpen={onMenu} />
      </TableCell>
    </TableRow>
  );
}

function AdminGuide() {
  const item = (term: string, text: string) => (
    <Stack spacing={0.5}>
      <Typography sx={{ fontSize: 12, fontWeight: 600 }}>{term}</Typography>
      <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.textSecondary }}>
        {text}
      </Typography>
    </Stack>
  );
  return (
    <Stack spacing={1.75} sx={{ width: 340, flexShrink: 0 }}>
      <Typography sx={{ fontSize: 13, fontWeight: 600 }}>What administrators can do</Typography>
      {item(
        'Disable an account',
        'Signs the person out everywhere at once and stops sign-in. Memberships and audit history stay; enable it again any time.',
      )}
      {item(
        'Password reset link',
        'For when email is off or not reaching them. Shown once, works once, expires in 1 hour.',
      )}
      {item(
        'Administrators',
        'Manage accounts on this instance only. Being an administrator does not open organizations you are not a member of.',
      )}
      <Stack spacing={0.75} sx={{ px: 1.75, py: 1.5, bgcolor: tokens.surfaceSunken }}>
        <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.textSecondary }}>
          The first administrator is made on the server, so it never depends on this page:
        </Typography>
        <Mono size={11}>npm run admin:grant -w @shipmap/api -- --email you@example.com</Mono>
      </Stack>
    </Stack>
  );
}

function Consequence({
  icon: Icon,
  danger,
  children,
}: {
  icon: LucideIcon;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <Stack direction="row" spacing={1.25} sx={{ alignItems: 'flex-start' }}>
      <Icon
        size={14}
        color={danger ? tokens.danger : tokens.textSecondary}
        style={{ flexShrink: 0, marginTop: 2 }}
      />
      <Typography sx={{ fontSize: 12, lineHeight: 1.45 }}>{children}</Typography>
    </Stack>
  );
}

function Banner({ children }: { children: ReactNode }) {
  return (
    <Box sx={{ px: 1.5, py: 1.25, bgcolor: tokens.warningSoft }}>
      <Typography sx={{ fontSize: 12, lineHeight: 1.45 }}>{children}</Typography>
    </Box>
  );
}

/** Organizations a 409 sole_owner named, or null for any other error. */
function soleOwnerOf(error: Error | null) {
  if (!(error instanceof ApiRequestError) || error.code !== 'sole_owner') return null;
  const parsed = SoleOwnerDetailsSchema.safeParse(error.details);
  return parsed.success ? parsed.data.organizations : [];
}

function DisableDialog({
  user,
  onClose,
  onDone,
}: {
  user: AdminUserSummary;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const name = nameOf(user);
  const disable = useApiMutation(
    () => api.post(`/v1/admin/users/${user.id}/disable`, {}, DisableUserResponseSchema),
    [['admin-users']],
    (result) =>
      onDone(
        `${name}'s account was disabled${
          result.revokedSessions > 0
            ? ` and ${result.revokedSessions} ${result.revokedSessions === 1 ? 'session was' : 'sessions were'} signed out`
            : ''
        }.`,
      ),
  );
  const soleOwner = soleOwnerOf(disable.error);
  const lastAdmin =
    disable.error instanceof ApiRequestError && disable.error.code === 'last_instance_admin';
  const refused = soleOwner !== null || lastAdmin;
  const firstOrg = user.memberships[0];
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 560 } } }}>
      <DialogHeader
        title={`Disable ${name}'s account?`}
        summary={`${user.email} is signed out everywhere right away and cannot sign in until an administrator enables the account again.`}
      />
      <DialogContent>
        <Stack spacing={1.25} sx={{ pt: 1 }}>
          {soleOwner !== null ? (
            <Banner>
              {name} is the only owner of{' '}
              {soleOwner.length > 0
                ? soleOwner.map((org) => org.name).join(', ')
                : 'an organization'}
              . Make another member an owner in that organization&apos;s Settings · Members first.
            </Banner>
          ) : lastAdmin ? (
            <Banner>
              {name} is the only administrator left. Make someone else an administrator first.
            </Banner>
          ) : (
            <>
              <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.textSecondary }}>
                What happens
              </Typography>
              <Consequence icon={LogOut} danger>
                Every session and refresh token ends now. An open dashboard shows Session ended at
                its next request.
              </Consequence>
              <Consequence icon={Lock} danger>
                Signing in, password reset links and any pending activation stop working.
              </Consequence>
              <Consequence icon={Users}>
                Memberships stay
                {firstOrg
                  ? `: ${name} is still ${firstOrg.role} of ${firstOrg.organizationName}`
                  : ''}
                , and the audit log keeps their name on past changes.
              </Consequence>
              <Consequence icon={KeyRound}>
                CI API keys belong to their application and keep working. Revoke them in Settings ·
                API keys if they should stop too.
              </Consequence>
              <MutationError error={disable.error} />
            </>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          color="error"
          disabled={refused || disable.isPending}
          onClick={() => disable.mutate(undefined)}
        >
          Disable account
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function ResetLinkDialog({ user, onClose }: { user: AdminUserSummary; onClose: () => void }) {
  const name = nameOf(user);
  const [result, setResult] = useState<AdminPasswordResetResponse | null>(null);
  const create = useApiMutation(
    () =>
      api.post(`/v1/admin/users/${user.id}/password-reset`, {}, AdminPasswordResetResponseSchema),
    [],
    setResult,
  );
  const link =
    result &&
    (result.resetUrl ??
      `${window.location.origin}/reset-password#token=${encodeURIComponent(result.resetToken)}`);
  const expires =
    result &&
    new Date(result.expiresAt).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
    });
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 560 } } }}>
      <DialogHeader
        title={`Password reset link for ${name}`}
        summary={
          result
            ? `Shown only now. It works once and expires in 1 hour, at ${expires}. Send it to ${name} yourself over a channel you trust, for example a direct message.`
            : `A one-time link that lets ${name} choose a new password. It works once, expires in 1 hour and replaces any earlier link.`
        }
      />
      <DialogContent>
        <Stack spacing={2.25} sx={{ pt: 1 }}>
          {link && <SecretBox value={link} />}
          <Steps
            title={result ? 'What happens next' : 'What happens'}
            items={[
              `${name} opens the link and chooses a new password of at least 12 characters.`,
              `Every session ${name} has is signed out, and earlier reset links stop working.`,
              'Creating another link here replaces this one. Shipmap does not record who it was sent to.',
            ]}
          />
          <MutationError error={create.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        {result ? (
          <Button variant="contained" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="outlined" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="contained"
              disabled={create.isPending}
              onClick={() => create.mutate(undefined)}
            >
              Create link
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  );
}

function AdminFlagDialog({
  user,
  grant,
  onClose,
  onDone,
}: {
  user: AdminUserSummary;
  grant: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const name = nameOf(user);
  const change = useApiMutation(
    () =>
      grant
        ? api.send('PUT', `/v1/admin/users/${user.id}/instance-admin`)
        : api.send('DELETE', `/v1/admin/users/${user.id}/instance-admin`),
    [['admin-users']],
    () =>
      onDone(grant ? `${name} is now an administrator.` : `${name} is no longer an administrator.`),
  );
  const lastAdmin =
    change.error instanceof ApiRequestError && change.error.code === 'last_instance_admin';
  return (
    <ConfirmDialog
      open
      title={grant ? `Make ${name} an administrator?` : `Remove ${name} as an administrator?`}
      confirmLabel={grant ? 'Make administrator' : 'Remove administrator'}
      cancelLabel="Cancel"
      busy={change.isPending}
      confirmDisabled={lastAdmin}
      onConfirm={() => change.mutate(undefined)}
      onClose={onClose}
    >
      {lastAdmin
        ? `${name} is the only administrator left. Make someone else an administrator first.`
        : grant
          ? `${name} will see every account on this instance and can disable accounts and create password reset links. It gives no access to organizations ${name} is not a member of.`
          : `${name} keeps their account and memberships but no longer sees this page.`}
      {!lastAdmin && change.error && (
        <Box sx={{ mt: 1.5 }}>
          <MutationError error={change.error} />
        </Box>
      )}
    </ConfirmDialog>
  );
}

/** ADR 0022: lets other organizations add this account, for instances without email. */
function VerifyEmailDialog({
  user,
  onClose,
  onDone,
}: {
  user: AdminUserSummary;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const name = nameOf(user);
  const verify = useApiMutation(
    () => api.post(`/v1/admin/users/${user.id}/verify-email`, {}, AdminUserSchema),
    [['admin-users']],
    () => onDone(`${user.email} is confirmed as ${name}'s address.`),
  );
  return (
    <ConfirmDialog
      open
      title={`Confirm that ${user.email} is ${name}'s?`}
      confirmLabel="Confirm email"
      cancelLabel="Cancel"
      busy={verify.isPending}
      onConfirm={() => verify.mutate(undefined)}
      onClose={onClose}
    >
      Do this only if you know {name} controls this mailbox. Until then other organizations cannot
      add the account, because whoever first added the address could have activated it. With email
      on, {name} can confirm it themselves by resetting their password by email.
      {verify.error && (
        <Box sx={{ mt: 1.5 }}>
          <MutationError error={verify.error} />
        </Box>
      )}
    </ConfirmDialog>
  );
}

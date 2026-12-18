import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  Menu,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import {
  ActivationTokenResponseSchema,
  AddMemberRequestSchema,
  AddMemberResponseSchema,
  MemberSchema,
  RoleSchema,
  pageSchema,
  type AddMemberResponse,
  type Member,
  type RoleName,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Info, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { api } from '../../api/client';
import { useInstance } from '../../api/instance';
import { ConfirmDialog, MutationError, useApiMutation } from '../../components/mutation';
import { QueryState } from '../../components/status';
import { useToast } from '../../components/toast';
import {
  Field,
  Note,
  Panel,
  StatusBadge,
  formatDay,
  initials,
  type Tone,
} from '../../components/ui';
import { tokens } from '../../theme';
import {
  DialogHeader,
  RowMenuButton,
  SecretBox,
  SettingsSection,
  Steps,
  daysUntil,
  settingsTableSx,
} from './parts';

const MemberPage = pageSchema(MemberSchema);
const ROLES = RoleSchema.options;

/** What each role can do; mirrors the API's role permissions (HANDOVER §5). */
const ROLE_GUIDE: Record<RoleName, string> = {
  owner: "Everything, including the organization's name and granting owner.",
  admin:
    'Members (not owners), applications, channels, keys, integrations, releases, rollouts, metrics, audit log.',
  publisher: 'Releases and rollouts: revoke, start, advance, pause, cancel. Reads metrics.',
  analyst: 'Reads releases, channels and update metrics.',
  viewer: 'Reads releases, channels and settings.',
};

const STATUS_TONE: Record<Member['status'], Tone> = {
  active: 'success',
  pending: 'warning',
  disabled: 'neutral',
};

/** "reads releases, channels and update metrics" for the role select. */
const roleSummary = (role: RoleName) =>
  ROLE_GUIDE[role].charAt(0).toLowerCase() + ROLE_GUIDE[role].slice(1).replace(/\.$/, '');

const article = (role: RoleName) => (/^[aeiou]/.test(role) ? 'an' : 'a');
const firstName = (member: Member) => member.displayName.split(/\s+/)[0] ?? member.email;

export function MemberSettings({
  orgId,
  orgName,
  appName,
  role,
  canManage,
  currentUserId,
}: {
  orgId: string;
  orgName: string;
  appName: string;
  role: RoleName | null;
  canManage: boolean;
  currentUserId: string;
}) {
  const toast = useToast();
  const isOwner = role === 'owner';
  const members = useQuery({
    queryKey: ['members', orgId],
    queryFn: ({ signal }) =>
      api.get(`/v1/organizations/${orgId}/members?limit=100`, MemberPage, signal),
  });
  const [adding, setAdding] = useState(false);
  const [activation, setActivation] = useState<{
    result: AddMemberResponse;
    reissued: boolean;
  } | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; member: Member } | null>(null);
  const [roleMenu, setRoleMenu] = useState<{ anchor: HTMLElement; member: Member } | null>(null);

  const changeRole = useApiMutation(
    (input: { userId: string; role: RoleName }) =>
      api.patch(
        `/v1/organizations/${orgId}/members/${input.userId}`,
        { role: input.role },
        MemberSchema,
      ),
    [['members', orgId], ['me']],
    (member) => toast(`${member.displayName} is now ${article(member.role)} ${member.role}`),
  );
  const remove = useApiMutation(
    (userId: string) => api.send('DELETE', `/v1/organizations/${orgId}/members/${userId}`),
    [['members', orgId], ['me']],
    () => setRemoving(null),
  );

  const reissue = useApiMutation(
    (userId: string) =>
      api.post(
        `/v1/organizations/${orgId}/members/${userId}/activation-token`,
        {},
        ActivationTokenResponseSchema,
      ),
    [['members', orgId]],
    (result) =>
      result.activationToken
        ? setActivation({ result, reissued: true })
        : toast(`We emailed ${result.member.email} a new invitation; the old link stops working.`),
  );

  const isSelf = (member: Member) => member.userId === currentUserId;
  /** Nobody changes their own role; only owners change owners. */
  const canEdit = (member: Member) =>
    canManage && !isSelf(member) && (isOwner || member.role !== 'owner');
  const leaving = removing !== null && isSelf(removing);

  return (
    <SettingsSection
      title="Members"
      help={`Members and roles belong to ${orgName} and apply to every application in it. Owners and admins manage members; only owners grant or change the owner role.`}
      action={
        canManage && (
          <Button variant="contained" startIcon={<UserPlus />} onClick={() => setAdding(true)}>
            Add member
          </Button>
        )
      }
    >
      <Stack direction={{ xs: 'column', lg: 'row' }} spacing={3} sx={{ alignItems: 'flex-start' }}>
        <Box sx={{ flex: 1, minWidth: 0, width: '100%' }}>
          <QueryState query={members}>
            {(page) => (
              <Panel>
                <Table sx={settingsTableSx}>
                  <TableHead>
                    <TableRow>
                      <TableCell>Member</TableCell>
                      <TableCell sx={{ width: 150 }}>Role</TableCell>
                      <TableCell sx={{ width: 200 }}>Status</TableCell>
                      <TableCell sx={{ width: 120 }}>Since</TableCell>
                      <TableCell sx={{ width: 52 }} />
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {page.items.map((member) => {
                      const self = isSelf(member);
                      const editable = canEdit(member);
                      return (
                        <TableRow key={member.userId} sx={{ height: 64 }}>
                          <TableCell>
                            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                              <Box
                                sx={{
                                  width: 32,
                                  height: 32,
                                  flexShrink: 0,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  bgcolor: self ? tokens.ink : tokens.surfaceSunken,
                                  color: self ? '#FFFFFF' : tokens.textSecondary,
                                  fontSize: 12,
                                  fontWeight: 600,
                                }}
                              >
                                {initials(member.displayName || member.email)}
                              </Box>
                              <Stack spacing={0.25} sx={{ minWidth: 0 }}>
                                <Stack direction="row" spacing={1} sx={{ alignItems: 'baseline' }}>
                                  <Typography sx={{ fontSize: 13, fontWeight: 600 }} noWrap>
                                    {member.displayName}
                                  </Typography>
                                  {self && (
                                    <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
                                      you
                                    </Typography>
                                  )}
                                </Stack>
                                <Typography
                                  sx={{ fontSize: 12, color: tokens.textSecondary }}
                                  noWrap
                                >
                                  {member.email}
                                </Typography>
                              </Stack>
                            </Stack>
                          </TableCell>
                          <TableCell>
                            <Box
                              component="button"
                              type="button"
                              disabled={!editable}
                              aria-label={`Role of ${member.email}: ${member.role}`}
                              aria-haspopup={editable ? 'menu' : undefined}
                              onClick={(event) =>
                                setRoleMenu({ anchor: event.currentTarget, member })
                              }
                              sx={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 0.75,
                                px: 1.25,
                                py: '5px',
                                border: `1px solid ${tokens.border}`,
                                bgcolor: tokens.surface,
                                fontFamily: tokens.fontUi,
                                fontSize: 12,
                                fontWeight: 500,
                                lineHeight: '16px',
                                color: tokens.ink,
                                cursor: editable ? 'pointer' : 'default',
                              }}
                            >
                              {member.role}
                              {editable && <ChevronDown size={12} color={tokens.textSecondary} />}
                            </Box>
                          </TableCell>
                          <TableCell>
                            <Stack spacing={0.375} sx={{ alignItems: 'flex-start' }}>
                              <StatusBadge
                                tone={STATUS_TONE[member.status]}
                                label={member.status}
                              />
                              {member.status === 'pending' && member.activationExpiresAt && (
                                <ActivationExpiry at={member.activationExpiresAt} />
                              )}
                            </Stack>
                          </TableCell>
                          <TableCell sx={{ fontSize: 12, color: tokens.textSecondary }}>
                            {formatDay(member.createdAt)}
                          </TableCell>
                          <TableCell align="right">
                            {(self || editable) && (
                              <RowMenuButton
                                label={`Actions for ${member.email}`}
                                onOpen={(anchor) => setMenu({ anchor, member })}
                              />
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </Panel>
            )}
          </QueryState>
        </Box>
        <Panel sx={{ width: { xs: '100%', lg: 340 }, flexShrink: 0, px: 2.5, py: 2.25 }}>
          <Stack spacing={1.5}>
            <Typography sx={{ fontSize: 13, fontWeight: 600 }}>What each role can do</Typography>
            {ROLES.map((value) => (
              <Stack key={value} spacing={0.25}>
                <Typography sx={{ fontSize: 12, fontWeight: 600 }}>{value}</Typography>
                <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.textSecondary }}>
                  {ROLE_GUIDE[value]}
                </Typography>
              </Stack>
            ))}
          </Stack>
        </Panel>
      </Stack>
      <MutationError error={changeRole.error ?? remove.error ?? reissue.error} />
      <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
        You cannot change your own role, and an organization always keeps at least one owner.
        Leaving removes your access to every application of {orgName}.
      </Typography>

      <Menu anchorEl={roleMenu?.anchor} open={roleMenu !== null} onClose={() => setRoleMenu(null)}>
        {ROLES.map((value) => (
          <MenuItem
            key={value}
            selected={roleMenu?.member.role === value}
            disabled={value === 'owner' && !isOwner}
            onClick={() => {
              if (roleMenu && roleMenu.member.role !== value) {
                changeRole.mutate({ userId: roleMenu.member.userId, role: value });
              }
              setRoleMenu(null);
            }}
          >
            {value}
          </MenuItem>
        ))}
      </Menu>
      <Menu anchorEl={menu?.anchor} open={menu !== null} onClose={() => setMenu(null)}>
        {menu && menu.member.status === 'pending' && canEdit(menu.member) && (
          <MenuItem
            disabled={reissue.isPending}
            onClick={() => {
              reissue.mutate(menu.member.userId);
              setMenu(null);
            }}
          >
            New activation token
          </MenuItem>
        )}
        <MenuItem
          sx={{ color: tokens.danger }}
          onClick={() => {
            setRemoving(menu?.member ?? null);
            setMenu(null);
          }}
        >
          {menu && isSelf(menu.member) ? 'Leave organization…' : 'Remove…'}
        </MenuItem>
      </Menu>

      <ConfirmDialog
        open={removing !== null}
        title={leaving ? `Leave ${orgName}?` : `Remove ${removing?.displayName ?? ''}?`}
        confirmLabel={leaving ? 'Leave' : 'Remove'}
        cancelLabel="Keep"
        busy={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing.userId)}
        onClose={() => setRemoving(null)}
      >
        {leaving
          ? `You lose access to ${appName} and every other application of ${orgName} at once.`
          : `${removing ? firstName(removing) : ''} loses access to ${appName} and every other application of ${orgName}. Their audit entries stay.`}
      </ConfirmDialog>
      {adding && (
        <AddMemberDialog
          orgId={orgId}
          orgName={orgName}
          isOwner={isOwner}
          onClose={() => setAdding(false)}
          onAdded={(result) => {
            setAdding(false);
            if (result.activationToken) {
              setActivation({ result, reissued: false });
            } else {
              toast(
                `${result.member.email} added as ${article(result.member.role)} ${result.member.role}${result.emailQueued ? '; we emailed them' : ''}`,
              );
            }
          }}
        />
      )}
      {activation?.result.activationToken && (
        <ActivationDialog
          result={activation.result}
          token={activation.result.activationToken}
          reissued={activation.reissued}
          orgName={orgName}
          onClose={() => setActivation(null)}
        />
      )}
    </SettingsSection>
  );
}

function AddMemberDialog({
  orgId,
  orgName,
  isOwner,
  onClose,
  onAdded,
}: {
  orgId: string;
  orgName: string;
  isOwner: boolean;
  onClose: () => void;
  onAdded: (result: AddMemberResponse) => void;
}) {
  const emailEnabled = useInstance()?.emailEnabled ?? false;
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<RoleName>('viewer');
  const [displayName, setDisplayName] = useState('');
  const parsed = AddMemberRequestSchema.safeParse({
    email: email.trim(),
    role,
    ...(displayName.trim() ? { displayName } : {}),
  });
  const add = useApiMutation(
    () => {
      if (!parsed.success) {
        throw new Error('Enter an email address.');
      }
      return api.post(`/v1/organizations/${orgId}/members`, parsed.data, AddMemberResponseSchema);
    },
    [['members', orgId]],
    onAdded,
  );
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 520 } } }}>
      <DialogHeader
        title="Add member"
        summary={`They get access to every application of ${orgName} with the role you choose.`}
      />
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Field
            label="Email"
            type="email"
            value={email}
            autoFocus
            placeholder="name@example.com"
            onChange={(event) => setEmail(event.target.value)}
          />
          <Field
            select
            label="Role"
            value={role}
            onChange={(event) => {
              const next = RoleSchema.safeParse(event.target.value);
              if (next.success) setRole(next.data);
            }}
          >
            {ROLES.map((value) => (
              <MenuItem key={value} value={value} disabled={value === 'owner' && !isOwner}>
                {value} — {roleSummary(value)}
              </MenuItem>
            ))}
          </Field>
          <Field
            label="Name (only if they have no account yet)"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
          />
          <Note icon={<Info size={14} />}>
            {emailEnabled
              ? 'If the email has no account, Shipmap creates one and emails them an invitation with the activation link; only they get it.'
              : 'If the email has no account, Shipmap creates one and gives you a one-time activation token.'}
          </Note>
          <MutationError error={add.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={!parsed.success || add.isPending}
          onClick={() => add.mutate(undefined)}
        >
          Add member
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** "activation expires in 6 days", amber on the last day, red once expired. */
function ActivationExpiry({ at }: { at: string }) {
  const days = daysUntil(at);
  const text =
    days <= 0
      ? 'activation expired'
      : `activation expires in ${days} ${days === 1 ? 'day' : 'days'}`;
  const color = days <= 0 ? tokens.danger : days === 1 ? tokens.warning : tokens.textTertiary;
  return <Typography sx={{ fontSize: 11, color }}>{text}</Typography>;
}

/** The activation token of a pending account, shown exactly once. */
function ActivationDialog({
  result,
  token,
  reissued,
  orgName,
  onClose,
}: {
  result: AddMemberResponse;
  token: string;
  reissued: boolean;
  orgName: string;
  onClose: () => void;
}) {
  const { member } = result;
  const days = result.activationExpiresAt ? daysUntil(result.activationExpiresAt) : null;
  const span = days === null ? '' : `${days} ${days === 1 ? 'day' : 'days'}`;
  const expiry = span ? ` and expires in ${span}` : '';
  const last = `They sign in as ${article(member.role)} ${member.role} of ${orgName}. Until then the member list shows them as pending; if the token expires, issue a new one from their row menu.`;
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 560 } } }}>
      {result.emailQueued ? (
        <DialogHeader
          title={`${reissued ? 'New invitation' : 'Invitation'} sent to ${firstName(member)}`}
          summary={`We're emailing ${member.email} an activation link${span ? ` that expires in ${span}` : ''}${reissued ? '; the previous one no longer works' : ''}. If it doesn't arrive, send them this token yourself; it is shown only now.`}
        />
      ) : (
        <DialogHeader
          title={`Send ${firstName(member)} the ${reissued ? 'new ' : ''}activation token`}
          summary={`${member.email} has ${reissued ? 'not activated their account yet; the previous token no longer works' : 'no account yet'}. Send this token to them yourself, for example in a direct message; it is shown only now${expiry}.`}
        />
      )}
      <DialogContent>
        <Stack spacing={2.25} sx={{ pt: 1 }}>
          <SecretBox value={token} />
          <Steps
            title="What they do"
            items={
              result.emailQueued
                ? [
                    'Open the link in the email, or choose Activate your account on the sign-in page and paste this token.',
                    'Choose a password of at least 12 characters.',
                    last,
                  ]
                : [
                    "Open the dashboard's sign-in page and choose Activate your account.",
                    'Paste the token and choose a password of at least 12 characters.',
                    last,
                  ]
            }
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="contained" onClick={onClose}>
          {result.emailQueued ? 'Done' : 'I have sent it'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

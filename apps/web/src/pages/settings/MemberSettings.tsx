import {
  Button,
  Chip,
  IconButton,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
} from '@mui/material';
import {
  AddMemberResponseSchema,
  MemberSchema,
  RoleSchema,
  pageSchema,
  type Member,
  type RoleName,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api/client';
import {
  ConfirmDialog,
  MutationError,
  SecretDialog,
  useApiMutation,
} from '../../components/mutation';
import { QueryState, formatDate } from '../../components/status';

const MemberPage = pageSchema(MemberSchema);
const ROLES = RoleSchema.options;

export function MemberSettings({
  orgId,
  canManage,
  currentUserId,
}: {
  orgId: string;
  canManage: boolean;
  currentUserId: string;
}) {
  const members = useQuery({
    queryKey: ['members', orgId],
    queryFn: ({ signal }) =>
      api.get(`/v1/organizations/${orgId}/members?limit=100`, MemberPage, signal),
  });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<RoleName>('viewer');
  const [activation, setActivation] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);

  const add = useApiMutation(
    () => api.post(`/v1/organizations/${orgId}/members`, { email, role }, AddMemberResponseSchema),
    [['members', orgId]],
    (result) => {
      setEmail('');
      if (result.activationToken) {
        setActivation(result.activationToken);
      }
    },
  );
  const changeRole = useApiMutation(
    (input: { userId: string; role: RoleName }) =>
      api.patch(
        `/v1/organizations/${orgId}/members/${input.userId}`,
        { role: input.role },
        MemberSchema,
      ),
    [['members', orgId], ['me']],
  );
  const remove = useApiMutation(
    (userId: string) => api.send('DELETE', `/v1/organizations/${orgId}/members/${userId}`),
    [['members', orgId], ['me']],
    () => setRemoving(null),
  );

  return (
    <Stack spacing={2}>
      <QueryState query={members}>
        {(page) => (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Member</TableCell>
                <TableCell>Status</TableCell>
                <TableCell>Role</TableCell>
                <TableCell>Since</TableCell>
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {page.items.map((member) => (
                <TableRow key={member.userId}>
                  <TableCell>
                    {member.displayName} · {member.email}
                    {member.userId === currentUserId ? ' (you)' : ''}
                  </TableCell>
                  <TableCell>
                    <Chip size="small" variant="outlined" label={member.status} />
                  </TableCell>
                  <TableCell>
                    <TextField
                      select
                      size="small"
                      value={member.role}
                      disabled={
                        !canManage || member.userId === currentUserId || changeRole.isPending
                      }
                      onChange={(event) => {
                        const next = RoleSchema.safeParse(event.target.value);
                        if (next.success) {
                          changeRole.mutate({ userId: member.userId, role: next.data });
                        }
                      }}
                    >
                      {ROLES.map((value) => (
                        <MenuItem key={value} value={value}>
                          {value}
                        </MenuItem>
                      ))}
                    </TextField>
                  </TableCell>
                  <TableCell>{formatDate(member.createdAt)}</TableCell>
                  <TableCell align="right">
                    {(canManage || member.userId === currentUserId) && (
                      <Tooltip
                        title={
                          member.userId === currentUserId ? 'Leave organization' : 'Remove member'
                        }
                      >
                        <IconButton
                          size="small"
                          onClick={() => setRemoving(member)}
                          aria-label={`Remove ${member.email}`}
                        >
                          ✕
                        </IconButton>
                      </Tooltip>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </QueryState>
      {canManage && (
        <Stack direction="row" spacing={1}>
          <TextField
            size="small"
            label="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <TextField
            select
            size="small"
            label="Role"
            value={role}
            onChange={(e) => {
              const next = RoleSchema.safeParse(e.target.value);
              if (next.success) setRole(next.data);
            }}
          >
            {ROLES.map((value) => (
              <MenuItem key={value} value={value}>
                {value}
              </MenuItem>
            ))}
          </TextField>
          <Button
            variant="outlined"
            disabled={!email || add.isPending}
            onClick={() => add.mutate(undefined)}
          >
            Add member
          </Button>
        </Stack>
      )}
      <MutationError error={add.error ?? changeRole.error ?? remove.error} />
      <ConfirmDialog
        open={removing !== null}
        title={removing?.userId === currentUserId ? 'Leave this organization?' : 'Remove member?'}
        confirmLabel={removing?.userId === currentUserId ? 'Leave' : 'Remove'}
        busy={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing.userId)}
        onClose={() => setRemoving(null)}
      >
        {removing?.email} loses access to this organization immediately.
      </ConfirmDialog>
      <SecretDialog
        secret={activation}
        title="Activation token"
        description="The new member has no account yet. Send them this token out of band; they set a password at POST /v1/auth/activate within 7 days."
        onClose={() => setActivation(null)}
      />
    </Stack>
  );
}

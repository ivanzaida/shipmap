import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { PasswordSchema, RevokedSessionsResponseSchema } from '@shipmap/contracts';
import { useState } from 'react';
import { api } from '../api/client';
import { MutationError, useApiMutation } from './mutation';

function sessionsMessage(count: number): string {
  return count === 1
    ? '1 other session was signed out.'
    : `${count} other sessions were signed out.`;
}

export function AccountDialog({
  open,
  email,
  onClose,
}: {
  open: boolean;
  email: string;
  onClose: () => void;
}) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const change = useApiMutation(
    () =>
      api.post('/v1/me/password', { currentPassword, newPassword }, RevokedSessionsResponseSchema),
    [],
    (result) => {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmation('');
      setNotice(`Password changed. ${sessionsMessage(result.revokedSessions)}`);
    },
  );
  const signOutOthers = useApiMutation(
    () => api.post('/v1/me/sessions/revoke-others', {}, RevokedSessionsResponseSchema),
    [],
    (result) => setNotice(sessionsMessage(result.revokedSessions)),
  );

  const strength = PasswordSchema.safeParse(newPassword);
  const mismatch = confirmation !== '' && confirmation !== newPassword;
  const ready = currentPassword !== '' && strength.success && confirmation === newPassword;

  function close() {
    setNotice(null);
    change.reset();
    signOutOthers.reset();
    onClose();
  }

  return (
    <Dialog open={open} onClose={close} fullWidth maxWidth="xs">
      <DialogTitle>Account</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Typography variant="body2" color="text.secondary">
            Signed in as {email}
          </Typography>
          {notice && <Alert severity="success">{notice}</Alert>}
          <Typography variant="subtitle2">Change password</Typography>
          <TextField
            size="small"
            type="password"
            label="Current password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
          <TextField
            size="small"
            type="password"
            label="New password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            error={newPassword !== '' && !strength.success}
            helperText="At least 12 characters. Other sessions are signed out."
          />
          <TextField
            size="small"
            type="password"
            label="Repeat new password"
            autoComplete="new-password"
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
            error={mismatch}
            helperText={mismatch ? 'Does not match' : ' '}
          />
          <Button
            variant="contained"
            sx={{ alignSelf: 'flex-start' }}
            disabled={!ready || change.isPending}
            onClick={() => change.mutate(undefined)}
          >
            Change password
          </Button>
          <MutationError error={change.error} />
          <Divider />
          <Typography variant="body2">
            Lost a device or signed in somewhere public? Sign out every session except this one.
          </Typography>
          <Button
            variant="outlined"
            color="warning"
            sx={{ alignSelf: 'flex-start' }}
            disabled={signOutOthers.isPending}
            onClick={() => signOutOthers.mutate(undefined)}
          >
            Sign out other sessions
          </Button>
          <MutationError error={signOutOthers.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}

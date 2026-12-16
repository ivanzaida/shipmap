import { Alert, Box, Button, Link, Paper, Stack, TextField, Typography } from '@mui/material';
import { ActivateAccountRequestSchema } from '@shipmap/contracts';
import { useState, type FormEvent } from 'react';
import { ApiRequestError } from '../api/client';
import { useSession } from '../auth/session';

export function LoginPage() {
  const [mode, setMode] = useState<'sign-in' | 'activate'>('sign-in');
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <Box sx={{ minHeight: '100vh', display: 'grid', placeItems: 'center', bgcolor: 'grey.50' }}>
      <Paper variant="outlined" sx={{ p: 4, width: 360 }}>
        {mode === 'sign-in' ? (
          <SignInForm
            notice={notice}
            onActivate={() => {
              setNotice(null);
              setMode('activate');
            }}
          />
        ) : (
          <ActivateForm
            onBack={() => setMode('sign-in')}
            onActivated={() => {
              setNotice('Account activated. Sign in with your email and the new password.');
              setMode('sign-in');
            }}
          />
        )}
      </Paper>
    </Box>
  );
}

function SignInForm({ notice, onActivate }: { notice: string | null; onActivate: () => void }) {
  const { login } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
    } catch (caught) {
      setError(
        caught instanceof ApiRequestError && caught.code === 'rate_limited'
          ? 'Too many attempts. Try again later.'
          : 'Invalid email or password.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <Stack spacing={2}>
        <Typography variant="h5" component="h1">
          Sign in to Shipmap
        </Typography>
        {notice && <Alert severity="success">{notice}</Alert>}
        {error && <Alert severity="error">{error}</Alert>}
        <TextField
          label="Email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
        />
        <TextField
          label="Password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
        <Button type="submit" variant="contained" disabled={busy}>
          Sign in
        </Button>
        <Typography variant="body2" color="text.secondary">
          Got an activation token?{' '}
          <Link component="button" type="button" onClick={onActivate}>
            Activate an account
          </Link>
        </Typography>
      </Stack>
    </form>
  );
}

/** Sets the password of a pending account with its one-time activation token. */
function ActivateForm({ onBack, onActivated }: { onBack: () => void; onActivated: () => void }) {
  const [token, setToken] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const parsed = ActivateAccountRequestSchema.safeParse({
    activationToken: token.trim(),
    password,
  });
  const mismatch = repeat !== '' && repeat !== password;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!parsed.success || mismatch) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/v1/auth/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(parsed.data),
      });
      if (response.ok) {
        onActivated();
      } else if (response.status === 429) {
        setError('Too many attempts. Try again later.');
      } else {
        setError(
          'The token is invalid, already used or expired. Ask an owner or admin of your organization.',
        );
      }
    } catch {
      setError('Could not reach Shipmap. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <Stack spacing={2}>
        <Typography variant="h5" component="h1">
          Activate your account
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Paste the activation token you were sent and choose a password.
        </Typography>
        {error && <Alert severity="error">{error}</Alert>}
        <TextField
          label="Activation token"
          autoComplete="off"
          value={token}
          onChange={(event) => setToken(event.target.value)}
          slotProps={{ htmlInput: { spellCheck: false } }}
          required
        />
        <TextField
          label="New password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          helperText="At least 12 characters."
          required
        />
        <TextField
          label="Repeat password"
          type="password"
          autoComplete="new-password"
          value={repeat}
          onChange={(event) => setRepeat(event.target.value)}
          error={mismatch}
          helperText={mismatch ? 'The passwords differ.' : ' '}
          required
        />
        <Button
          type="submit"
          variant="contained"
          disabled={busy || !parsed.success || mismatch || repeat === ''}
        >
          Activate
        </Button>
        <Link component="button" type="button" onClick={onBack} sx={{ alignSelf: 'flex-start' }}>
          Back to sign in
        </Link>
      </Stack>
    </form>
  );
}

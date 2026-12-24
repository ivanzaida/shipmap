import {
  Alert,
  AlertTitle,
  Box,
  Button,
  CircularProgress,
  IconButton,
  InputAdornment,
  Link,
  Stack,
  TextField,
  Typography,
  type TextFieldProps,
} from '@mui/material';
import { ActivateAccountRequestSchema, PasswordResetCompleteSchema } from '@shipmap/contracts';
import {
  ArrowLeft,
  Check,
  Eye,
  EyeOff,
  Link as LinkIcon,
  Mail,
  Route,
  Server,
  X,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiRequestError } from '../api/client';
import { useInstance } from '../api/instance';
import type { AuthRoute } from '../auth/routes';
import { useSession } from '../auth/session';
import { Field } from '../components/ui';
import { hasUnsaved } from '../notes/unsaved';
import { tokens } from '../theme';

/**
 * The one-time token of a reset or invitation link travels after `#`, which
 * browsers never send to a server (ADR 0012). It is read once when the app
 * loads and removed from the address bar at once, so it does not linger in
 * history or get copied along with the URL.
 */
const linkToken: string | null = (() => {
  const match = /^#token=([^&]+)/.exec(window.location.hash);
  if (!match?.[1]) {
    return null;
  }
  window.history.replaceState(null, '', window.location.pathname);
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
})();

type Notice = 'activated' | 'password-changed' | null;
type Failure = 'credentials' | 'disabled' | 'rate' | 'network' | 'token' | null;

/** 401 is a wrong secret, 429 a rate limit; anything else means Shipmap did not answer properly. */
const failureOf = (error: unknown): Exclude<Failure, null> =>
  error instanceof ApiRequestError && error.status === 401
    ? 'credentials'
    : error instanceof ApiRequestError && error.code === 'account_disabled'
      ? 'disabled'
      : error instanceof ApiRequestError && error.status === 429
        ? 'rate'
        : 'network';

async function postJson(path: string, body: object): Promise<void> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const code =
      typeof payload === 'object' && payload !== null && 'code' in payload
        ? String(payload.code)
        : 'http_error';
    throw new ApiRequestError(response.status, code, `HTTP ${response.status}`);
  }
}

export function LoginPage({
  route,
  onNavigate,
  signedInAs,
}: {
  route: AuthRoute;
  onNavigate: (route: AuthRoute) => void;
  /** Who is signed in when a reset or activation link opens in a signed-in tab. */
  signedInAs: string | null;
}) {
  const [email, setEmail] = useState('');
  const [notice, setNotice] = useState<Notice>(null);
  const instance = useInstance();
  const emailEnabled = instance?.emailEnabled ?? false;

  const go = (next: AuthRoute, nextNotice: Notice = null) => {
    setNotice(nextNotice);
    onNavigate(next);
  };

  return (
    <Shell>
      {route === 'sign-in' && (
        <SignInForm
          email={email}
          onEmail={setEmail}
          notice={notice}
          emailEnabled={emailEnabled}
          onForgot={() => go('forgot')}
          onActivate={() => go('activate')}
        />
      )}
      {route === 'forgot' && (
        <ForgotForm
          email={email}
          onEmail={setEmail}
          emailEnabled={instance?.emailEnabled}
          onBack={() => go('sign-in')}
        />
      )}
      {route === 'reset' && (
        <ResetForm
          signedInAs={signedInAs}
          onDone={() => go('sign-in', 'password-changed')}
          onNewLink={() => go('forgot')}
          onBack={() => go('sign-in')}
        />
      )}
      {route === 'activate' && (
        <ActivateForm
          signedInAs={signedInAs}
          onDone={() => go('sign-in', 'activated')}
          onBack={() => go('sign-in')}
        />
      )}
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <Box
      component="main"
      sx={{ minHeight: '100vh', bgcolor: tokens.bg, display: 'grid', placeItems: 'center', p: 3 }}
    >
      <Stack spacing={2.5} sx={{ width: 400, maxWidth: '100%', alignItems: 'center' }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <Route size={22} color={tokens.ink} aria-hidden />
          <Typography sx={{ fontSize: 20, fontWeight: 600, letterSpacing: -0.3 }}>
            Shipmap
          </Typography>
        </Stack>
        <Stack
          spacing={2.5}
          sx={{
            width: '100%',
            p: 4,
            bgcolor: tokens.surface,
            border: `1px solid ${tokens.border}`,
          }}
        >
          {children}
        </Stack>
        <Stack
          direction="row"
          spacing={0.75}
          sx={{ alignItems: 'center', color: tokens.textTertiary }}
        >
          <Server size={12} aria-hidden />
          <Typography sx={{ fontFamily: tokens.fontData, fontSize: 11 }}>
            {window.location.host}
          </Typography>
        </Stack>
      </Stack>
    </Box>
  );
}

function CardHeader({ title, summary }: { title: string; summary?: ReactNode }) {
  return (
    <Stack spacing={0.75}>
      <Typography component="h1" sx={{ fontSize: 20, fontWeight: 600, letterSpacing: -0.2 }}>
        {title}
      </Typography>
      {summary && (
        <Typography sx={{ fontSize: 12, lineHeight: 1.5, color: tokens.textSecondary }}>
          {summary}
        </Typography>
      )}
    </Stack>
  );
}

function Rule() {
  return <Box sx={{ height: '1px', bgcolor: tokens.border }} />;
}

function TextLink({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <Link
      component="button"
      type="button"
      underline="hover"
      onClick={onClick}
      sx={{ fontWeight: 500 }}
    >
      {children}
    </Link>
  );
}

function BackLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <>
      <Rule />
      <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', color: tokens.accent }}>
        <ArrowLeft size={14} aria-hidden />
        <TextLink onClick={onClick}>{label}</TextLink>
      </Stack>
    </>
  );
}

function Message({
  tone,
  title,
  children,
}: {
  tone: 'error' | 'warning' | 'success' | 'info';
  title?: string;
  children?: ReactNode;
}) {
  return (
    <Alert severity={tone} role={tone === 'error' || tone === 'warning' ? 'alert' : 'status'}>
      {title && <AlertTitle sx={{ fontSize: 12, fontWeight: 600, mb: 0.25 }}>{title}</AlertTitle>}
      {children}
    </Alert>
  );
}

function FailureMessage({ failure }: { failure: Failure }) {
  switch (failure) {
    case 'credentials':
      return <Message tone="error">Wrong email or password.</Message>;
    case 'disabled':
      return (
        <Message tone="error">
          This account is disabled. Ask an administrator of this Shipmap instance to enable it.
        </Message>
      );
    case 'rate':
      return (
        <Message tone="warning" title="Too many attempts">
          Wait a few minutes, then try again.
        </Message>
      );
    case 'network':
      return (
        <Message tone="error" title="Can't reach Shipmap">
          Check your connection and try again. If it keeps failing, ask whoever runs this server.
        </Message>
      );
    default:
      return null;
  }
}

/** A password input with a show/hide toggle and an optional link beside its label. */
function PasswordField({
  label,
  aside,
  help,
  ...props
}: Omit<TextFieldProps, 'label' | 'type'> & {
  label: string;
  aside?: ReactNode;
  help?: ReactNode;
}) {
  const id = useId();
  const [shown, setShown] = useState(false);
  return (
    <Stack spacing={0.75}>
      <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <Typography
          component="label"
          htmlFor={id}
          sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}
        >
          {label}
        </Typography>
        {aside}
      </Stack>
      <TextField
        id={id}
        size="small"
        fullWidth
        hiddenLabel
        type={shown ? 'text' : 'password'}
        slotProps={{
          input: {
            endAdornment: (
              <InputAdornment position="end">
                <IconButton
                  size="small"
                  edge="end"
                  aria-label={shown ? 'Hide password' : 'Show password'}
                  onClick={() => setShown((value) => !value)}
                  sx={{ color: tokens.textTertiary }}
                >
                  {shown ? <EyeOff size={14} /> : <Eye size={14} />}
                </IconButton>
              </InputAdornment>
            ),
          },
        }}
        {...props}
      />
      {help}
    </Stack>
  );
}

function Hint({ ok, children }: { ok: boolean | null; children: ReactNode }) {
  const color = ok === null ? tokens.textTertiary : ok ? tokens.success : tokens.danger;
  return (
    <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', color }}>
      {ok === false ? <X size={12} aria-hidden /> : <Check size={12} aria-hidden />}
      <Typography sx={{ fontSize: 12, color }}>{children}</Typography>
    </Stack>
  );
}

/** New password and its repeat, checked as you type (12 to 256 characters, both equal). */
function NewPasswordFields({
  password,
  repeat,
  onPassword,
  onRepeat,
  disabled,
}: {
  password: string;
  repeat: string;
  onPassword: (value: string) => void;
  onRepeat: (value: string) => void;
  disabled: boolean;
}) {
  const length = password.length;
  const lengthOk = length === 0 ? null : length >= 12 && length <= 256;
  const lengthText =
    length > 256
      ? 'At most 256 characters'
      : length > 0 && length < 12
        ? `${length} of at least 12 characters`
        : 'At least 12 characters';
  const matchOk = repeat === '' ? null : repeat === password;
  return (
    <>
      <PasswordField
        label="New password"
        autoComplete="new-password"
        value={password}
        disabled={disabled}
        onChange={(event) => onPassword(event.target.value)}
        error={lengthOk === false}
        help={<Hint ok={lengthOk}>{lengthText}</Hint>}
        required
      />
      <PasswordField
        label="Repeat password"
        autoComplete="new-password"
        value={repeat}
        disabled={disabled}
        onChange={(event) => onRepeat(event.target.value)}
        error={matchOk === false}
        help={
          matchOk !== null && (
            <Hint ok={matchOk}>{matchOk ? 'The passwords match' : 'The passwords differ'}</Hint>
          )
        }
        required
      />
    </>
  );
}

function SubmitButton({
  busy,
  label,
  busyLabel,
  disabled,
}: {
  busy: boolean;
  label: string;
  busyLabel: string;
  disabled?: boolean;
}) {
  return (
    <Button
      type="submit"
      variant="contained"
      fullWidth
      disabled={busy || disabled}
      startIcon={busy ? <CircularProgress size={12} color="inherit" /> : undefined}
    >
      {busy ? busyLabel : label}
    </Button>
  );
}

function SignInForm({
  email,
  onEmail,
  notice,
  emailEnabled,
  onForgot,
  onActivate,
}: {
  email: string;
  onEmail: (value: string) => void;
  notice: Notice;
  emailEnabled: boolean;
  onForgot: () => void;
  onActivate: () => void;
}) {
  const { login, ended, dismissEnded } = useSession();
  const [password, setPassword] = useState('');
  const [failure, setFailure] = useState<Failure>(null);
  const [busy, setBusy] = useState(false);
  const [forgotNote, setForgotNote] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  // After a wrong password the field is cleared; focus it once it is enabled again.
  useEffect(() => {
    if (failure === 'credentials' && !busy) {
      passwordRef.current?.focus();
    }
  }, [failure, busy]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setFailure(null);
    try {
      await login(email.trim(), password);
      dismissEnded();
    } catch (caught) {
      const reason = failureOf(caught);
      setFailure(reason);
      if (reason === 'credentials') {
        setPassword('');
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <Stack spacing={2.5}>
        <CardHeader title="Sign in" summary="Use the email you were added to Shipmap with." />
        {failure ? (
          <FailureMessage failure={failure} />
        ) : notice === 'activated' ? (
          <Message tone="success" title="Account activated">
            Sign in with your email and the new password.
          </Message>
        ) : notice === 'password-changed' ? (
          <Message tone="success" title="Password changed">
            Sign in with your email and the new password. You were signed out everywhere else.
          </Message>
        ) : (
          ended && (
            <Message tone="info" title="You were signed out">
              Your session ended. Sign in again to continue.
              {hasUnsaved() && ' The release notes you were writing are kept in this tab.'}
            </Message>
          )
        )}
        <Stack spacing={2}>
          <Field
            label="Email"
            type="email"
            autoComplete="username"
            autoFocus
            value={email}
            disabled={busy}
            onChange={(event) => onEmail(event.target.value)}
            required
          />
          <PasswordField
            label="Password"
            autoComplete="current-password"
            inputRef={passwordRef}
            value={password}
            disabled={busy}
            onChange={(event) => setPassword(event.target.value)}
            required
            aside={
              <Link
                component="button"
                type="button"
                underline="hover"
                sx={{ fontSize: 12, fontWeight: 500 }}
                onClick={() => (emailEnabled ? onForgot() : setForgotNote((value) => !value))}
              >
                Forgot your password?
              </Link>
            }
            help={
              forgotNote && (
                <Stack spacing={0.5} sx={{ bgcolor: tokens.surfaceSunken, px: 1.5, py: 1.25 }}>
                  <Typography sx={{ fontSize: 12, fontWeight: 600 }}>
                    Passwords can't be reset on this server
                  </Typography>
                  <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.textSecondary }}>
                    Email isn't set up here. Ask whoever runs this Shipmap server.
                  </Typography>
                </Stack>
              )
            }
          />
          <SubmitButton
            busy={busy}
            label="Sign in"
            busyLabel="Signing in…"
            disabled={!email.trim() || !password}
          />
        </Stack>
        <Rule />
        <Typography sx={{ color: tokens.textSecondary }}>
          Got an activation token? <TextLink onClick={onActivate}>Activate your account</TextLink>
        </Typography>
      </Stack>
    </form>
  );
}

function ForgotForm({
  email,
  onEmail,
  emailEnabled,
  onBack,
}: {
  email: string;
  onEmail: (value: string) => void;
  /** Unknown until the server answers; only a definite false shows the email-off note. */
  emailEnabled: boolean | undefined;
  onBack: () => void;
}) {
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [failure, setFailure] = useState<Failure | 'disabled'>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setFailure(null);
    try {
      await postJson('/v1/auth/password-reset', { email: email.trim() });
      setSentTo(email.trim());
    } catch (caught) {
      setFailure(
        caught instanceof ApiRequestError && caught.code === 'email_disabled'
          ? 'disabled'
          : failureOf(caught) === 'rate'
            ? 'rate'
            : 'network',
      );
    } finally {
      setBusy(false);
    }
  }

  if (sentTo) {
    return (
      <>
        <Box
          sx={{
            width: 40,
            height: 40,
            bgcolor: tokens.accentSoft,
            color: tokens.accent,
            display: 'grid',
            placeItems: 'center',
          }}
        >
          <Mail size={20} aria-hidden />
        </Box>
        <CardHeader
          title="Check your email"
          summary={`If ${sentTo} has a Shipmap account, a link to set a new password is on its way. It works once and expires in 1 hour.`}
        />
        <Stack spacing={0.5} sx={{ bgcolor: tokens.surfaceSunken, px: 1.5, py: 1.25 }}>
          <Typography sx={{ fontSize: 12, fontWeight: 600 }}>
            Nothing after a few minutes?
          </Typography>
          <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.textSecondary }}>
            Check spam, and that this is the email you were added with. Each new link replaces the
            previous one.
          </Typography>
        </Stack>
        <Typography sx={{ color: tokens.textSecondary }}>
          Wrong address? <TextLink onClick={() => setSentTo(null)}>Use another email</TextLink>
        </Typography>
        <BackLink label="Back to sign in" onClick={onBack} />
      </>
    );
  }

  const off = emailEnabled === false || failure === 'disabled';
  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <Stack spacing={2.5}>
        <CardHeader
          title="Reset your password"
          summary="Enter the email of your account. If it has one, we'll send a link to set a new password. The link works once and expires in 1 hour."
        />
        {off ? (
          <Message tone="info" title="Passwords can't be reset on this server">
            Email isn't set up here. Ask whoever runs this Shipmap server.
          </Message>
        ) : (
          <FailureMessage failure={failure} />
        )}
        <Stack spacing={2}>
          <Field
            label="Email"
            type="email"
            autoComplete="username"
            autoFocus
            value={email}
            disabled={busy || off}
            onChange={(event) => onEmail(event.target.value)}
            required
          />
          <SubmitButton
            busy={busy}
            label="Send reset link"
            busyLabel="Sending…"
            disabled={off || !email.trim()}
          />
        </Stack>
        <BackLink label="Back to sign in" onClick={onBack} />
      </Stack>
    </form>
  );
}

function SignedInNote({ name, children }: { name: string; children: ReactNode }) {
  return (
    <Message tone="info" title={`You are signed in as ${name}`}>
      {children}
    </Message>
  );
}

function ResetForm({
  signedInAs,
  onDone,
  onNewLink,
  onBack,
}: {
  signedInAs: string | null;
  onDone: () => void;
  onNewLink: () => void;
  onBack: () => void;
}) {
  const { logout } = useSession();
  const [token] = useState(linkToken);
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [failure, setFailure] = useState<Failure>(token ? null : 'token');
  const [busy, setBusy] = useState(false);
  const parsed = PasswordResetCompleteSchema.safeParse({ resetToken: token ?? '', password });
  const ready = parsed.success && repeat === password;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || !parsed.success) return;
    setBusy(true);
    setFailure(null);
    try {
      await postJson('/v1/auth/password-reset/complete', parsed.data);
      if (signedInAs) {
        await logout();
      }
      onDone();
    } catch (caught) {
      const reason = failureOf(caught);
      setFailure(reason === 'credentials' ? 'token' : reason);
    } finally {
      setBusy(false);
    }
  }

  if (failure === 'token') {
    return (
      <>
        <CardHeader title="Set a new password" />
        <Message tone="error" title="This link doesn't work">
          It is wrong, already used or more than 1 hour old.
        </Message>
        <Button variant="contained" fullWidth onClick={onNewLink}>
          Send a new link
        </Button>
        <BackLink
          label={signedInAs ? 'Back to the dashboard' : 'Back to sign in'}
          onClick={onBack}
        />
      </>
    );
  }

  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <Stack spacing={2.5}>
        <CardHeader
          title="Set a new password"
          summary="Choose a new password for your account. Every session signs out, on all devices, and you sign in again."
        />
        {signedInAs && (
          <SignedInNote name={signedInAs}>
            Setting a password here signs you out everywhere, this tab too.
          </SignedInNote>
        )}
        <FailureMessage failure={failure} />
        <Stack spacing={2}>
          <NewPasswordFields
            password={password}
            repeat={repeat}
            onPassword={setPassword}
            onRepeat={setRepeat}
            disabled={busy}
          />
          <SubmitButton
            busy={busy}
            label="Set password"
            busyLabel="Setting password…"
            disabled={!ready}
          />
        </Stack>
        <BackLink
          label={signedInAs ? 'Back to the dashboard' : 'Back to sign in'}
          onClick={onBack}
        />
      </Stack>
    </form>
  );
}

function ActivateForm({
  signedInAs,
  onDone,
  onBack,
}: {
  signedInAs: string | null;
  onDone: () => void;
  onBack: () => void;
}) {
  const [fromLink, setFromLink] = useState(linkToken !== null);
  const [token, setToken] = useState(linkToken ?? '');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [failure, setFailure] = useState<Failure>(null);
  const [busy, setBusy] = useState(false);
  const [activated, setActivated] = useState(false);
  const parsed = ActivateAccountRequestSchema.safeParse({
    activationToken: token.trim(),
    password,
  });
  const ready = parsed.success && repeat === password;
  const back = signedInAs ? 'Back to the dashboard' : 'Back to sign in';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || !parsed.success) return;
    setBusy(true);
    setFailure(null);
    try {
      await postJson('/v1/auth/activate', parsed.data);
      if (signedInAs) {
        setActivated(true);
      } else {
        onDone();
      }
    } catch (caught) {
      const reason = failureOf(caught);
      setFailure(reason === 'credentials' ? 'token' : reason);
    } finally {
      setBusy(false);
    }
  }

  if (activated) {
    return (
      <>
        <CardHeader title="Activate your account" />
        <Message tone="success" title="Account activated">
          Its owner can now sign in with their email and the new password. You stay signed in as{' '}
          {signedInAs}.
        </Message>
        <BackLink label={back} onClick={onBack} />
      </>
    );
  }

  return (
    <form onSubmit={(event) => void submit(event)} noValidate>
      <Stack spacing={2.5}>
        <CardHeader
          title="Activate your account"
          summary={
            fromLink
              ? 'Choose a password to finish setting up your account. You then sign in with your email and this password.'
              : 'Paste the token an owner or admin sent you and choose a password. The token works once and expires 7 days after it was issued.'
          }
        />
        {signedInAs && (
          <SignedInNote name={signedInAs}>
            This link activates another account; you stay signed in.
          </SignedInNote>
        )}
        {failure === 'token' ? (
          <Message tone="error" title="This token doesn't work">
            It is wrong, already used or expired. Ask an owner or admin of your organization for a
            new one.
          </Message>
        ) : (
          <FailureMessage failure={failure} />
        )}
        <Stack spacing={2}>
          {fromLink ? (
            <Stack
              direction="row"
              spacing={1.25}
              sx={{ alignItems: 'center', bgcolor: tokens.successSoft, px: 1.5, py: 1.25 }}
            >
              <LinkIcon size={14} color={tokens.success} aria-hidden />
              <Typography sx={{ fontWeight: 500, flexGrow: 1 }}>
                Token from your invitation link
              </Typography>
              <Link
                component="button"
                type="button"
                underline="hover"
                sx={{ fontSize: 12, fontWeight: 500 }}
                onClick={() => {
                  setFromLink(false);
                  setToken('');
                }}
              >
                Paste another
              </Link>
            </Stack>
          ) : (
            <Field
              label="Activation token"
              autoComplete="off"
              autoFocus
              value={token}
              disabled={busy}
              onChange={(event) => setToken(event.target.value)}
              slotProps={{
                htmlInput: {
                  spellCheck: false,
                  style: { fontFamily: tokens.fontData, fontSize: 12 },
                },
              }}
              required
            />
          )}
          <NewPasswordFields
            password={password}
            repeat={repeat}
            onPassword={setPassword}
            onRepeat={setRepeat}
            disabled={busy}
          />
          <SubmitButton
            busy={busy}
            label="Activate account"
            busyLabel="Activating…"
            disabled={!ready}
          />
        </Stack>
        <BackLink label={back} onClick={onBack} />
      </Stack>
    </form>
  );
}

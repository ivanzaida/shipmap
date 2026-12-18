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
  ApiKeySchema,
  ApiKeyScopeSchema,
  CreateApiKeyRequestSchema,
  CreateApiKeyResponseSchema,
  CreateSigningKeyRequestSchema,
  ReleaseSchema,
  SigningKeySchema,
  pageSchema,
  type ApiKey,
  type ApiKeyScopeName,
  type CreateApiKeyResponse,
  type Release,
  type SigningKey,
  type SigningKeyPurpose,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { KeyRound, Plus, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { ApiRequestError, api } from '../../api/client';
import { ConfirmDialog, MutationError, useApiMutation } from '../../components/mutation';
import { QueryState } from '../../components/status';
import { useToast } from '../../components/toast';
import {
  CopyButton,
  Field,
  Mono,
  Panel,
  Segmented,
  StatusBadge,
  formatDay,
} from '../../components/ui';
import { tokens } from '../../theme';
import {
  CodeBlock,
  DialogHeader,
  OptionCard,
  RowMenuButton,
  SecretBox,
  SettingsSection,
  Steps,
  TwoLine,
  dayMonth,
  dayMonthTime,
  daysUntil,
  settingsTableSx,
} from './parts';

const ApiKeyPage = pageSchema(ApiKeySchema);
const SigningKeyPage = pageSchema(SigningKeySchema);
const ReleasePage = pageSchema(ReleaseSchema);
const SCOPES = ApiKeyScopeSchema.options;

const SCOPE_HELP: Record<ApiKeyScopeName, string> = {
  'releases.read': 'Read releases, channels and rollouts.',
  'releases.write': 'Create releases and upload artifacts.',
  'releases.publish':
    'Publish and revoke releases; start, advance, pause, resume and cancel rollouts; withdraw from channels.',
};

const LIFETIMES = [
  { value: 30, label: '30 days' },
  { value: 90, label: '90 days' },
  { value: 180, label: '180 days' },
  { value: 365, label: '1 year' },
];

/** Under this many days the expiry turns amber. */
const EXPIRY_WARNING_DAYS = 14;

const inDays = (days: number) => `in ${days} ${days === 1 ? 'day' : 'days'}`;

function keyState(key: ApiKey): 'active' | 'expired' | 'revoked' {
  if (key.revokedAt) return 'revoked';
  return new Date(key.expiresAt).getTime() <= Date.now() ? 'expired' : 'active';
}

const KEY_TONE = { active: 'success', expired: 'neutral', revoked: 'danger' } as const;

// API keys --------------------------------------------------------------------

export function ApiKeySettings({ appId, appName }: { appId: string; appName: string }) {
  const toast = useToast();
  const keys = useQuery({
    queryKey: ['api-keys', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/api-keys?limit=100`, ApiKeyPage, signal),
  });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreateApiKeyResponse | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; key: ApiKey } | null>(null);
  const revoke = useApiMutation(
    (id: string) => api.post(`/v1/api-keys/${id}/revoke`, {}, ApiKeySchema),
    [['api-keys', appId]],
    (key) => {
      setRevoking(null);
      toast(`${key.name} revoked`);
    },
  );

  return (
    <SettingsSection
      title="CI API keys"
      help={`Keys for the shipmap CLI in your build pipeline. Each key works only for ${appName}, can never manage members, keys or applications, and expires. The secret is shown once.`}
      action={
        <Button variant="contained" startIcon={<Plus />} onClick={() => setCreating(true)}>
          Create key
        </Button>
      }
    >
      <QueryState query={keys}>
        {(page) => (
          <Panel>
            {page.items.length === 0 ? (
              <Typography sx={{ px: 2.5, py: 2.5, color: tokens.textSecondary }}>
                No API keys yet. Create one for the pipeline that publishes {appName}.
              </Typography>
            ) : (
              <Table sx={settingsTableSx}>
                <TableHead>
                  <TableRow>
                    <TableCell>Key</TableCell>
                    <TableCell sx={{ width: 380 }}>Scopes</TableCell>
                    <TableCell sx={{ width: 130 }}>Expires</TableCell>
                    <TableCell sx={{ width: 130 }}>Last used</TableCell>
                    <TableCell sx={{ width: 100 }}>Status</TableCell>
                    <TableCell sx={{ width: 52 }} />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {page.items.map((key) => {
                    const state = keyState(key);
                    const days = daysUntil(key.expiresAt);
                    return (
                      <TableRow key={key.id} sx={{ height: 62 }}>
                        <TableCell>
                          <TwoLine
                            strong
                            primary={key.name}
                            secondary={`created ${dayMonth(key.createdAt)}`}
                          />
                        </TableCell>
                        <TableCell>
                          <Stack direction="row" useFlexGap sx={{ gap: 0.75, flexWrap: 'wrap' }}>
                            {key.scopes.map((scope) => (
                              <Box
                                key={scope}
                                sx={{ px: 0.75, py: '2px', bgcolor: tokens.surfaceSunken }}
                              >
                                <Mono size={11} color={tokens.textSecondary}>
                                  {scope}
                                </Mono>
                              </Box>
                            ))}
                          </Stack>
                        </TableCell>
                        <TableCell>
                          <TwoLine
                            primary={formatDay(key.expiresAt)}
                            secondary={
                              state === 'revoked'
                                ? undefined
                                : state === 'expired'
                                  ? 'expired'
                                  : inDays(days)
                            }
                            secondaryColor={
                              state === 'active' && days < EXPIRY_WARNING_DAYS
                                ? tokens.warning
                                : tokens.textTertiary
                            }
                          />
                        </TableCell>
                        <TableCell sx={{ fontSize: 12, color: tokens.textSecondary }}>
                          {key.lastUsedAt ? dayMonthTime(key.lastUsedAt) : '—'}
                        </TableCell>
                        <TableCell>
                          <StatusBadge tone={KEY_TONE[state]} label={state} />
                        </TableCell>
                        <TableCell align="right">
                          {state === 'active' && (
                            <RowMenuButton
                              label={`Actions for ${key.name}`}
                              onOpen={(anchor) => setMenu({ anchor, key })}
                            />
                          )}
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
          <Typography sx={{ fontSize: 13, fontWeight: 600 }}>Use it in the pipeline</Typography>
          <CodeBlock
            lines={[
              // The dashboard is served from the same origin as /v1 (docs/operations.md).
              `export SHIPMAP_ENDPOINT=${window.location.origin}`,
              'export SHIPMAP_API_KEY=shm_…   # from your CI secret store',
              `shipmap release create --app ${appId} --version 1.4.0`,
            ]}
          />
        </Stack>
      </Panel>

      <Menu anchorEl={menu?.anchor} open={menu !== null} onClose={() => setMenu(null)}>
        <MenuItem
          sx={{ color: tokens.danger }}
          onClick={() => {
            setRevoking(menu?.key ?? null);
            setMenu(null);
          }}
        >
          Revoke…
        </MenuItem>
      </Menu>
      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke ${revoking?.name ?? ''}?`}
        confirmLabel="Revoke key"
        cancelLabel="Keep"
        busy={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        onClose={() => setRevoking(null)}
      >
        Pipelines that use it stop working immediately: their next request fails with 401.
        Revocation cannot be undone; create a new key instead.
      </ConfirmDialog>
      {creating && (
        <CreateApiKeyDialog
          appId={appId}
          onClose={() => setCreating(false)}
          onCreated={(result) => {
            setCreating(false);
            setCreated(result);
          }}
        />
      )}
      {created && <ApiKeySecretDialog created={created} onClose={() => setCreated(null)} />}
    </SettingsSection>
  );
}

function CreateApiKeyDialog({
  appId,
  onClose,
  onCreated,
}: {
  appId: string;
  onClose: () => void;
  onCreated: (result: CreateApiKeyResponse) => void;
}) {
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiKeyScopeName[]>(['releases.read', 'releases.write']);
  const [days, setDays] = useState(90);
  const parsed = CreateApiKeyRequestSchema.safeParse({ name, scopes, expiresInDays: days });
  const create = useApiMutation(
    () => {
      if (!parsed.success) {
        throw new Error('Name the key and choose at least one scope.');
      }
      return api.post(
        `/v1/applications/${appId}/api-keys`,
        parsed.data,
        CreateApiKeyResponseSchema,
      );
    },
    [['api-keys', appId]],
    onCreated,
  );
  const expires = new Date(Date.now() + days * 86_400_000).toISOString();
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 560 } } }}>
      <DialogHeader
        title="Create a CI API key"
        summary="For the shipmap CLI in one pipeline. Give it only what that pipeline does."
      />
      <DialogContent>
        <Stack spacing={2.25} sx={{ pt: 1 }}>
          <Field
            label="Name"
            value={name}
            placeholder="ci-pipeline"
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <Stack spacing={1} role="group" aria-label="Scopes">
            <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
              Scopes
            </Typography>
            {SCOPES.map((scope) => (
              <OptionCard
                key={scope}
                kind="checkbox"
                checked={scopes.includes(scope)}
                title={scope}
                description={SCOPE_HELP[scope]}
                onToggle={() =>
                  setScopes((current) =>
                    current.includes(scope)
                      ? current.filter((item) => item !== scope)
                      : SCOPES.filter((item) => item === scope || current.includes(item)),
                  )
                }
              />
            ))}
          </Stack>
          <Stack spacing={0.75}>
            <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
              Expires after
            </Typography>
            <Box sx={{ alignSelf: 'flex-start' }}>
              <Segmented
                label="Expires after"
                options={LIFETIMES}
                value={days}
                onChange={setDays}
              />
            </Box>
            <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
              Expires {formatDay(expires)}. Create a new key before then; an expired key fails with
              401.
            </Typography>
          </Stack>
          <MutationError error={create.error} />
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
          Create key
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** The new key's secret, shown exactly once. */
function ApiKeySecretDialog({
  created,
  onClose,
}: {
  created: CreateApiKeyResponse;
  onClose: () => void;
}) {
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 560 } } }}>
      <DialogHeader
        title="Copy the key now"
        summary={`${created.apiKey.name} was created. Store the secret in your CI's secret store as SHIPMAP_API_KEY; it is shown only now.`}
      />
      <DialogContent>
        <Stack spacing={2.25} sx={{ pt: 1 }}>
          <SecretBox value={created.secret} />
          <Stack
            direction="row"
            spacing={1.25}
            sx={{ alignItems: 'center', px: 1.5, py: 1.25, bgcolor: tokens.warningSoft }}
          >
            <TriangleAlert size={14} color={tokens.warning} style={{ flexShrink: 0 }} />
            <Typography sx={{ fontSize: 12, color: tokens.warning }}>
              Shipmap keeps only a hash. If it is lost or leaks, revoke it and create a new one.
            </Typography>
          </Stack>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="contained" onClick={onClose}>
          I have stored it
        </Button>
      </DialogActions>
    </Dialog>
  );
}

// Signing keys ----------------------------------------------------------------

/** Signed releases per key id, from the release list (signedManifest.keyId). */
function signedByKey(releases: Release[]): Map<string, { count: number; latest: Release }> {
  const byKey = new Map<string, { count: number; latest: Release }>();
  const when = (release: Release) => release.publishedAt ?? release.createdAt;
  for (const release of releases) {
    const keyId = release.signedManifest?.keyId;
    if (!keyId) continue;
    const entry = byKey.get(keyId);
    if (!entry) {
      byKey.set(keyId, { count: 1, latest: release });
    } else {
      entry.count += 1;
      if (when(release) > when(entry.latest)) entry.latest = release;
    }
  }
  return byKey;
}

export function SigningKeySettings({ appId, canManage }: { appId: string; canManage: boolean }) {
  const toast = useToast();
  const keys = useQuery({
    queryKey: ['signing-keys', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/signing-keys?limit=100`, SigningKeyPage, signal),
  });
  const releases = useQuery({
    queryKey: ['releases', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/releases?limit=100`, ReleasePage, signal),
  });
  const signed = useMemo(() => signedByKey(releases.data?.items ?? []), [releases.data]);
  // Counts come from the newest 100 releases; more exist when there is a next page.
  const more = releases.data?.nextCursor ? '+' : '';
  const [registering, setRegistering] = useState(false);
  const [revoking, setRevoking] = useState<SigningKey | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; key: SigningKey } | null>(null);
  const revoke = useApiMutation(
    (id: string) => api.post(`/v1/signing-keys/${id}/revoke`, {}, SigningKeySchema),
    [['signing-keys', appId]],
    (key) => {
      setRevoking(null);
      toast(`${key.name} revoked`);
    },
  );

  return (
    <SettingsSection
      title="Signing keys"
      help="Public halves of the Ed25519 keys your pipeline signs with. Release keys sign release manifests: publishing is refused unless the manifest verifies against an active release key here. Freshness keys sign channel heads (ADR 0021) and can never sign a release. Private keys never reach Shipmap."
      action={
        canManage && (
          <Button variant="contained" startIcon={<Plus />} onClick={() => setRegistering(true)}>
            Register key
          </Button>
        )
      }
    >
      <QueryState query={keys}>
        {(page) => (
          <Panel>
            {page.items.length === 0 ? (
              <Typography sx={{ px: 2.5, py: 2.5, color: tokens.textSecondary }}>
                No signing keys yet. Generate one with shipmap key generate and register its public
                key; publishing is refused until then.
              </Typography>
            ) : (
              <Table sx={settingsTableSx}>
                <TableHead>
                  <TableRow>
                    <TableCell>Key</TableCell>
                    <TableCell sx={{ width: 110 }}>Purpose</TableCell>
                    <TableCell sx={{ width: 330 }}>Key id</TableCell>
                    <TableCell sx={{ width: 150 }}>Registered</TableCell>
                    <TableCell sx={{ width: 150 }}>Signed releases</TableCell>
                    <TableCell sx={{ width: 110 }}>Status</TableCell>
                    <TableCell sx={{ width: 52 }} />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {page.items.map((key) => {
                    const usage = signed.get(key.keyId);
                    return (
                      <TableRow key={key.id} sx={{ height: 62 }}>
                        <TableCell>
                          <TwoLine strong primary={key.name} />
                        </TableCell>
                        <TableCell>
                          <StatusBadge
                            tone={key.purpose === 'freshness' ? 'accent' : 'neutral'}
                            label={PURPOSE_LABEL[key.purpose]}
                          />
                        </TableCell>
                        <TableCell>
                          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                            <Mono size={12} color={tokens.textSecondary}>
                              {key.keyId}
                            </Mono>
                            <CopyButton value={key.keyId} label="Copy key id" />
                          </Stack>
                        </TableCell>
                        <TableCell sx={{ fontSize: 12, color: tokens.textSecondary }}>
                          {formatDay(key.createdAt)}
                        </TableCell>
                        <TableCell>
                          {key.purpose === 'freshness' ? (
                            <TwoLine primary="—" secondary="signs channel heads" />
                          ) : releases.isPending ? (
                            <TwoLine primary="…" />
                          ) : (
                            <TwoLine
                              primary={`${usage?.count ?? 0}${more}`}
                              secondary={usage ? `latest ${usage.latest.version}` : undefined}
                            />
                          )}
                        </TableCell>
                        <TableCell>
                          <StatusBadge
                            tone={key.status === 'active' ? 'success' : 'danger'}
                            label={key.status}
                          />
                        </TableCell>
                        <TableCell align="right">
                          {canManage && key.status === 'active' && (
                            <RowMenuButton
                              label={`Actions for ${key.name}`}
                              onOpen={(anchor) => setMenu({ anchor, key })}
                            />
                          )}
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
          <Typography sx={{ fontSize: 13, fontWeight: 600 }}>Rotate or replace a key</Typography>
          <Steps
            items={[
              'Generate a new key where you build and register its public half here; both keys work while you switch the pipeline over.',
              'Revoke the old key: new publishes with it are refused. Releases it already signed stay published and keep verifying.',
              'If a private key leaked, revoke it, revoke releases you did not publish on Releases, and ship an app update that pins the new key.',
            ]}
          />
        </Stack>
      </Panel>

      <Menu anchorEl={menu?.anchor} open={menu !== null} onClose={() => setMenu(null)}>
        <MenuItem
          sx={{ color: tokens.danger }}
          onClick={() => {
            setRevoking(menu?.key ?? null);
            setMenu(null);
          }}
        >
          Revoke…
        </MenuItem>
      </Menu>
      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke ${revoking?.name ?? ''}?`}
        confirmLabel="Revoke key"
        cancelLabel="Keep"
        busy={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        onClose={() => setRevoking(null)}
      >
        Key {revoking?.keyId.slice(0, 8)}… can no longer publish. Releases it already signed stay
        published and keep verifying. If it leaked, also revoke releases you did not publish.
      </ConfirmDialog>
      {registering && (
        <RegisterSigningKeyDialog
          appId={appId}
          onClose={() => setRegistering(false)}
          onRegistered={(key) => {
            setRegistering(false);
            toast(`${key.name} registered`);
          }}
        />
      )}
    </SettingsSection>
  );
}

const PURPOSE_LABEL: Record<SigningKeyPurpose, string> = {
  release: 'Release',
  freshness: 'Freshness',
};

/** First 32 hex characters of the SHA-256 of the raw key, as the server and CLI compute it. */
async function keyIdOf(publicKey: string): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null;
  const base64 = publicKey.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (bytes.length !== 32) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function RegisterSigningKeyDialog({
  appId,
  onClose,
  onRegistered,
}: {
  appId: string;
  onClose: () => void;
  onRegistered: (key: SigningKey) => void;
}) {
  const [name, setName] = useState('');
  const [publicKey, setPublicKey] = useState('');
  const [purpose, setPurpose] = useState<SigningKeyPurpose>('release');
  const [keyId, setKeyId] = useState<string | null>(null);
  const trimmed = publicKey.trim();
  const parsed = CreateSigningKeyRequestSchema.safeParse({ name, publicKey: trimmed, purpose });
  const keyValid =
    parsed.success || !parsed.error.issues.some((issue) => issue.path[0] === 'publicKey');
  useEffect(() => {
    let current = true;
    setKeyId(null);
    if (CreateSigningKeyRequestSchema.shape.publicKey.safeParse(trimmed).success) {
      void keyIdOf(trimmed)
        .catch(() => null)
        .then((id) => current && setKeyId(id));
    }
    return () => {
      current = false;
    };
  }, [trimmed]);
  const register = useApiMutation(
    () => {
      if (!parsed.success) {
        throw new Error('Name the key and paste its public key.');
      }
      return api.post(`/v1/applications/${appId}/signing-keys`, parsed.data, SigningKeySchema);
    },
    [['signing-keys', appId]],
    onRegistered,
  );
  const exists =
    register.error instanceof ApiRequestError && register.error.code === 'signing_key_exists';
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 560 } } }}>
      <DialogHeader
        title="Register a signing key"
        summary="Paste the public key printed by the CLI. Shipmap checks that it is a 32-byte Ed25519 key and shows its key id."
      />
      <DialogContent>
        <Stack spacing={2.25} sx={{ pt: 1 }}>
          <CodeBlock
            lines={[
              '$ shipmap key generate --out release.key',
              '# prints publicKey (43 characters) and keyId',
            ]}
          />
          <Stack spacing={0.75}>
            <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
              Purpose
            </Typography>
            <Segmented
              label="Key purpose"
              value={purpose}
              onChange={(value) => {
                setPurpose(value);
                register.reset();
              }}
              options={[
                { value: 'release', label: 'Release' },
                { value: 'freshness', label: 'Freshness' },
              ]}
            />
            <Typography sx={{ fontSize: 11, lineHeight: 1.45, color: tokens.textTertiary }}>
              {purpose === 'release'
                ? 'Signs release manifests. Fixed once registered.'
                : 'Signs channel heads only (shipmap head sign / refresh), usually from a CI refresh job. It can never publish a release. Fixed once registered.'}
            </Typography>
          </Stack>
          <Field
            label="Name"
            value={name}
            placeholder={purpose === 'release' ? 'release key' : 'freshness key'}
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <Field
            label="Public key (base64url, 43 characters)"
            value={publicKey}
            onChange={(event) => {
              setPublicKey(event.target.value);
              register.reset();
            }}
            error={
              exists
                ? 'This key is already registered for this application.'
                : trimmed !== '' && !keyValid
                  ? 'Must be 43 base64url characters: the publicKey printed by shipmap key generate.'
                  : null
            }
            slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: tokens.fontData } } }}
          />
          {keyId && (
            <Stack
              direction="row"
              spacing={1.25}
              sx={{ alignItems: 'center', px: 1.5, py: 1.25, bgcolor: tokens.surfaceSunken }}
            >
              <KeyRound size={14} color={tokens.textSecondary} />
              <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>Key id</Typography>
              <Mono size={12}>{keyId}</Mono>
            </Stack>
          )}
          {!exists && <MutationError error={register.error} />}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={!parsed.success || register.isPending}
          onClick={() => register.mutate(undefined)}
        >
          Register key
        </Button>
      </DialogActions>
    </Dialog>
  );
}

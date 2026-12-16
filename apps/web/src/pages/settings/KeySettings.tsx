import {
  Button,
  Checkbox,
  Chip,
  FormControlLabel,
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
  ApiKeySchema,
  ApiKeyScopeSchema,
  CreateApiKeyResponseSchema,
  SigningKeySchema,
  pageSchema,
  type ApiKeyScopeName,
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

const ApiKeyPage = pageSchema(ApiKeySchema);
const SigningKeyPage = pageSchema(SigningKeySchema);
const SCOPES = ApiKeyScopeSchema.options;

export function ApiKeySettings({ appId }: { appId: string }) {
  const keys = useQuery({
    queryKey: ['api-keys', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/api-keys?limit=100`, ApiKeyPage, signal),
  });
  const [name, setName] = useState('');
  const [days, setDays] = useState('90');
  const [scopes, setScopes] = useState<ApiKeyScopeName[]>(['releases.read', 'releases.write']);
  const [secret, setSecret] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<{ id: string; name: string } | null>(null);

  const create = useApiMutation(
    () =>
      api.post(
        `/v1/applications/${appId}/api-keys`,
        { name, scopes, expiresInDays: Number(days) },
        CreateApiKeyResponseSchema,
      ),
    [['api-keys', appId]],
    (result) => {
      setName('');
      setSecret(result.secret);
    },
  );
  const revoke = useApiMutation(
    (id: string) => api.post(`/v1/api-keys/${id}/revoke`, {}, ApiKeySchema),
    [['api-keys', appId]],
    () => setRevoking(null),
  );

  return (
    <Stack spacing={2}>
      <QueryState query={keys}>
        {(page) => (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Name</TableCell>
                <TableCell>Scopes</TableCell>
                <TableCell>Expires</TableCell>
                <TableCell>Last used</TableCell>
                <TableCell>Status</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {page.items.map((key) => (
                <TableRow key={key.id}>
                  <TableCell>{key.name}</TableCell>
                  <TableCell>{key.scopes.join(', ')}</TableCell>
                  <TableCell>{formatDate(key.expiresAt)}</TableCell>
                  <TableCell>{formatDate(key.lastUsedAt)}</TableCell>
                  <TableCell>
                    {key.revokedAt ? (
                      <Chip size="small" label="revoked" />
                    ) : (
                      <Button
                        size="small"
                        color="error"
                        onClick={() => setRevoking({ id: key.id, name: key.name })}
                      >
                        Revoke
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </QueryState>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }} useFlexGap>
        <TextField
          size="small"
          label="Key name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <TextField
          size="small"
          label="Expires in days"
          type="number"
          value={days}
          onChange={(e) => setDays(e.target.value)}
          sx={{ width: 140 }}
        />
        {SCOPES.map((scope) => (
          <FormControlLabel
            key={scope}
            control={
              <Checkbox
                size="small"
                checked={scopes.includes(scope)}
                onChange={(event) =>
                  setScopes((current) =>
                    event.target.checked ? [...current, scope] : current.filter((s) => s !== scope),
                  )
                }
              />
            }
            label={scope}
          />
        ))}
        <Button
          variant="outlined"
          disabled={!name || scopes.length === 0 || create.isPending}
          onClick={() => create.mutate(undefined)}
        >
          Create key
        </Button>
      </Stack>
      <MutationError error={create.error ?? revoke.error} />
      <ConfirmDialog
        open={revoking !== null}
        title="Revoke API key?"
        confirmLabel="Revoke"
        busy={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        onClose={() => setRevoking(null)}
      >
        Pipelines using “{revoking?.name}” stop working immediately. This cannot be undone.
      </ConfirmDialog>
      <SecretDialog
        secret={secret}
        title="New CI API key"
        description="Store it as SHIPMAP_API_KEY in your pipeline's secret store."
        onClose={() => setSecret(null)}
      />
    </Stack>
  );
}

export function SigningKeySettings({ appId, canManage }: { appId: string; canManage: boolean }) {
  const keys = useQuery({
    queryKey: ['signing-keys', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/signing-keys?limit=100`, SigningKeyPage, signal),
  });
  const [name, setName] = useState('');
  const [publicKey, setPublicKey] = useState('');
  const [revoking, setRevoking] = useState<{ id: string; keyId: string } | null>(null);
  const register = useApiMutation(
    () =>
      api.post(
        `/v1/applications/${appId}/signing-keys`,
        { name, publicKey: publicKey.trim() },
        SigningKeySchema,
      ),
    [['signing-keys', appId]],
    () => {
      setName('');
      setPublicKey('');
    },
  );
  const revoke = useApiMutation(
    (id: string) => api.post(`/v1/signing-keys/${id}/revoke`, {}, SigningKeySchema),
    [['signing-keys', appId]],
    () => setRevoking(null),
  );
  return (
    <Stack spacing={2}>
      <Typography variant="body2" color="text.secondary">
        Register the public half of keys created with <code>shipmap key generate</code>. Private
        keys never leave the publisher. Revoking a key stops new publishes; releases it already
        signed stay published.
      </Typography>
      <QueryState query={keys}>
        {(page) => (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Name</TableCell>
                <TableCell>Key id</TableCell>
                <TableCell>Registered</TableCell>
                <TableCell>Status</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {page.items.map((key) => (
                <TableRow key={key.id}>
                  <TableCell>{key.name}</TableCell>
                  <TableCell>
                    <code>{key.keyId}</code>
                  </TableCell>
                  <TableCell>{formatDate(key.createdAt)}</TableCell>
                  <TableCell>
                    {key.status === 'revoked' ? (
                      <Chip size="small" label="revoked" />
                    ) : canManage ? (
                      <Button
                        size="small"
                        color="error"
                        onClick={() => setRevoking({ id: key.id, keyId: key.keyId })}
                      >
                        Revoke
                      </Button>
                    ) : (
                      <Chip size="small" color="success" label="active" />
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
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <TextField
            size="small"
            label="Public key (base64url)"
            value={publicKey}
            onChange={(e) => setPublicKey(e.target.value)}
            sx={{ flexGrow: 1 }}
          />
          <Button
            variant="outlined"
            disabled={!name || !publicKey || register.isPending}
            onClick={() => register.mutate(undefined)}
          >
            Register
          </Button>
        </Stack>
      )}
      <MutationError error={register.error ?? revoke.error} />
      <ConfirmDialog
        open={revoking !== null}
        title="Revoke signing key?"
        confirmLabel="Revoke key"
        busy={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        onClose={() => setRevoking(null)}
      >
        Key {revoking?.keyId} can no longer publish releases. If it was compromised, also revoke
        releases you did not publish and ship an app update that pins a new key.
      </ConfirmDialog>
    </Stack>
  );
}

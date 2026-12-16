import {
  Alert,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  MenuItem,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import {
  ChannelSchema,
  CreateIncomingWebhookRequestSchema,
  IncomingEventTypeSchema,
  IncomingWebhookSchema,
  IncomingWebhookTokenResponseSchema,
  UpdateIncomingWebhookRequestSchema,
  pageSchema,
  type Channel,
  type IncomingEventTypeName,
  type IncomingWebhook,
  type IncomingWebhookTokenResponse,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { api } from '../../api/client';
import {
  ConfirmDialog,
  MutationError,
  SecretDialog,
  useApiMutation,
} from '../../components/mutation';
import { QueryState, formatDate } from '../../components/status';

const IncomingWebhookList = z.array(IncomingWebhookSchema);
const ChannelPage = pageSchema(ChannelSchema);

/** What each typed event does; the action is fixed per type (ADR 0011). */
const EVENT_TYPES: Record<IncomingEventTypeName, { label: string; action: string }> = {
  crash_spike: { label: 'Crash spike', action: 'pause the running rollout in' },
};

const RESULT_LABELS: Record<NonNullable<IncomingWebhook['lastResult']>, string> = {
  paused: 'Paused the rollout',
  already_paused: 'Already paused',
  no_running_rollout: 'No running rollout',
  rejected_signature: 'Rejected: bad signature',
};

const EXAMPLE_HEADER = 'Sentry-Hook-Signature';

/** The dashboard is served from the same origin as /v1 (docs/operations.md). */
const fullUrl = (response: IncomingWebhookTokenResponse): string =>
  `${window.location.origin}${response.path}`;

const firstIssue = (error: z.ZodError): string => {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || 'value'}: ${issue.message}` : 'Invalid input';
};

export function IncomingWebhookSettings({ appId }: { appId: string }) {
  const key = ['incoming-webhooks', appId];
  const webhooks = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/incoming-webhooks`, IncomingWebhookList, signal),
  });
  const channels = useQuery({
    queryKey: ['channels', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/channels?limit=100`, ChannelPage, signal),
  });
  const channelList = channels.data?.items ?? [];
  const channelName = (id: string) => channelList.find((c) => c.id === id)?.slug ?? 'a channel';

  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<IncomingWebhook | null>(null);
  const [rotating, setRotating] = useState<IncomingWebhook | null>(null);
  const [deleting, setDeleting] = useState<IncomingWebhook | null>(null);
  const [url, setUrl] = useState<string | null>(null);

  const toggle = useApiMutation(
    (input: { id: string; enabled: boolean }) =>
      api.patch(
        `/v1/incoming-webhooks/${input.id}`,
        { enabled: input.enabled },
        IncomingWebhookSchema,
      ),
    [key],
  );
  const rotate = useApiMutation(
    (id: string) =>
      api.post(`/v1/incoming-webhooks/${id}/rotate-token`, {}, IncomingWebhookTokenResponseSchema),
    [key],
    (result) => {
      setRotating(null);
      setUrl(fullUrl(result));
    },
  );
  const remove = useApiMutation(
    (id: string) => api.send('DELETE', `/v1/incoming-webhooks/${id}`),
    [key],
    () => setDeleting(null),
  );

  return (
    <Stack spacing={2}>
      <Typography variant="body2" color="text.secondary">
        URLs an outside tool calls to report a typed event. A crash spike — decided by your crash
        tool's own alert threshold — pauses the running rollout of one channel. Pausing stops
        expansion; installations already eligible can still get the release. Shipmap never stores
        the request body.
      </Typography>
      <QueryState query={webhooks}>
        {(items) =>
          items.length === 0 ? (
            <Typography color="text.secondary">
              No incoming webhooks yet. Create one and paste its URL into your crash tool's alert.
            </Typography>
          ) : (
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Name</TableCell>
                  <TableCell>Event → action</TableCell>
                  <TableCell>Verification</TableCell>
                  <TableCell>Last call</TableCell>
                  <TableCell>Enabled</TableCell>
                  <TableCell />
                </TableRow>
              </TableHead>
              <TableBody>
                {items.map((hook) => (
                  <TableRow key={hook.id}>
                    <TableCell>{hook.name}</TableCell>
                    <TableCell>
                      {EVENT_TYPES[hook.eventType].label} → pause{' '}
                      <code>{channelName(hook.channelId)}</code>
                    </TableCell>
                    <TableCell>
                      {hook.signatureHeader ? (
                        <Chip
                          size="small"
                          color="success"
                          variant="outlined"
                          label={`HMAC · ${hook.signatureHeader}`}
                        />
                      ) : (
                        <Chip size="small" variant="outlined" label="URL token only" />
                      )}
                    </TableCell>
                    <TableCell>
                      {hook.lastResult ? (
                        <Stack spacing={0.5}>
                          <Typography
                            variant="body2"
                            color={
                              hook.lastResult === 'rejected_signature' ? 'error' : 'text.primary'
                            }
                          >
                            {RESULT_LABELS[hook.lastResult]}
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            {formatDate(hook.lastCalledAt)}
                          </Typography>
                        </Stack>
                      ) : (
                        <Typography variant="body2" color="text.secondary">
                          Never called
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      <Switch
                        size="small"
                        checked={hook.enabled}
                        disabled={toggle.isPending}
                        slotProps={{ input: { 'aria-label': `Enable ${hook.name}` } }}
                        onChange={(event) =>
                          toggle.mutate({ id: hook.id, enabled: event.target.checked })
                        }
                      />
                    </TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      <Button size="small" onClick={() => setEditing(hook)}>
                        Edit
                      </Button>
                      <Button size="small" onClick={() => setRotating(hook)}>
                        New URL
                      </Button>
                      <Button size="small" color="error" onClick={() => setDeleting(hook)}>
                        Delete
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )
        }
      </QueryState>
      <Button
        variant="outlined"
        sx={{ alignSelf: 'flex-start' }}
        disabled={channelList.length === 0}
        onClick={() => setCreating(true)}
      >
        Add incoming webhook
      </Button>
      <MutationError error={toggle.error ?? rotate.error ?? remove.error} />
      {creating && (
        <CreateIncomingDialog
          appId={appId}
          channels={channelList}
          onClose={() => setCreating(false)}
          onCreated={(result) => {
            setCreating(false);
            setUrl(fullUrl(result));
          }}
        />
      )}
      {editing && (
        <EditIncomingDialog
          appId={appId}
          webhook={editing}
          channels={channelList}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmDialog
        open={rotating !== null}
        title="Replace the URL?"
        confirmLabel="Replace URL"
        busy={rotate.isPending}
        onConfirm={() => rotating && rotate.mutate(rotating.id)}
        onClose={() => setRotating(null)}
      >
        The current URL of “{rotating?.name}” stops working immediately. Update the alert in your
        crash tool right after, or crash spikes will no longer pause rollouts.
      </ConfirmDialog>
      <ConfirmDialog
        open={deleting !== null}
        title="Delete incoming webhook?"
        confirmLabel="Delete"
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        onClose={() => setDeleting(null)}
      >
        Calls to the URL of “{deleting?.name}” will answer 404 and pause nothing. Rollouts it
        already paused stay paused.
      </ConfirmDialog>
      <SecretDialog
        secret={url}
        title="Incoming webhook URL"
        description="Paste this URL as the webhook of the alert in your crash tool that fires on a crash spike (for example a Sentry alert). The URL itself is the credential."
        onClose={() => setUrl(null)}
      />
    </Stack>
  );
}

function SignatureFields({
  header,
  secret,
  onHeader,
  onSecret,
}: {
  header: string;
  secret: string;
  onHeader: (value: string) => void;
  onSecret: (value: string) => void;
}) {
  return (
    <>
      <TextField
        size="small"
        label="Signature header"
        value={header}
        placeholder={EXAMPLE_HEADER}
        helperText={`Header carrying the hex HMAC-SHA256 of the raw body, e.g. ${EXAMPLE_HEADER}.`}
        onChange={(event) => onHeader(event.target.value)}
        slotProps={{ htmlInput: { style: { fontFamily: 'monospace' } } }}
      />
      <TextField
        size="small"
        label="Shared secret"
        type="password"
        autoComplete="off"
        value={secret}
        helperText="The same secret the tool signs with (8–256 characters). It is never shown again."
        onChange={(event) => onSecret(event.target.value)}
      />
    </>
  );
}

function ChannelSelect({
  channels,
  value,
  onChange,
}: {
  channels: Channel[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <TextField
      select
      size="small"
      label="Action: pause the running rollout in"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {channels.map((channel) => (
        <MenuItem key={channel.id} value={channel.id}>
          {channel.name} ({channel.slug})
        </MenuItem>
      ))}
    </TextField>
  );
}

function CreateIncomingDialog({
  appId,
  channels,
  onClose,
  onCreated,
}: {
  appId: string;
  channels: Channel[];
  onClose: () => void;
  onCreated: (result: IncomingWebhookTokenResponse) => void;
}) {
  const [name, setName] = useState('');
  const [eventType, setEventType] = useState<IncomingEventTypeName>('crash_spike');
  const [channelId, setChannelId] = useState(channels[0]?.id ?? '');
  const [verify, setVerify] = useState(false);
  const [header, setHeader] = useState(EXAMPLE_HEADER);
  const [secret, setSecret] = useState('');
  const parsed = CreateIncomingWebhookRequestSchema.safeParse({
    name,
    eventType,
    channelId,
    ...(verify ? { signature: { header, secret } } : {}),
  });
  const create = useApiMutation(
    () => {
      if (!parsed.success) {
        throw new Error(firstIssue(parsed.error));
      }
      return api.post(
        `/v1/applications/${appId}/incoming-webhooks`,
        parsed.data,
        IncomingWebhookTokenResponseSchema,
      );
    },
    [['incoming-webhooks', appId]],
    onCreated,
  );
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Add incoming webhook</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Typography variant="body2" color="text.secondary">
            Shipmap gives you a URL for your crash tool's alert. Calling it can do exactly one
            thing: pause a channel's running rollout.
          </Typography>
          <TextField
            size="small"
            label="Name"
            value={name}
            placeholder="Sentry crash spike"
            onChange={(event) => setName(event.target.value)}
          />
          <TextField
            select
            size="small"
            label="Incoming event"
            value={eventType}
            helperText="Your tool decides when a crash spike happened (its own threshold, e.g. crash-free sessions below 95%). Each event type has one fixed action."
            onChange={(event) => {
              const next = IncomingEventTypeSchema.safeParse(event.target.value);
              if (next.success) {
                setEventType(next.data);
              }
            }}
          >
            {Object.entries(EVENT_TYPES).map(([value, type]) => (
              <MenuItem key={value} value={value}>
                {type.label} <code style={{ marginLeft: 8, opacity: 0.6 }}>{value}</code>
              </MenuItem>
            ))}
          </TextField>
          <ChannelSelect channels={channels} value={channelId} onChange={setChannelId} />
          <FormControlLabel
            control={<Switch checked={verify} onChange={(e) => setVerify(e.target.checked)} />}
            label="Verify a body signature"
          />
          {verify ? (
            <SignatureFields
              header={header}
              secret={secret}
              onHeader={setHeader}
              onSecret={setSecret}
            />
          ) : (
            <Typography variant="caption" color="text.secondary">
              Without a signature, the URL token alone authorizes calls.
            </Typography>
          )}
          {!parsed.success && name !== '' && (
            <Typography variant="caption" color="text.secondary">
              {firstIssue(parsed.error)}
            </Typography>
          )}
          <MutationError error={create.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="contained"
          disabled={!parsed.success || create.isPending}
          onClick={() => create.mutate(undefined)}
        >
          Create URL
        </Button>
      </DialogActions>
    </Dialog>
  );
}

const SignatureChangeSchema = z.enum(['keep', 'set', 'off']);
type SignatureChange = z.infer<typeof SignatureChangeSchema>;

function EditIncomingDialog({
  appId,
  webhook,
  channels,
  onClose,
}: {
  appId: string;
  webhook: IncomingWebhook;
  channels: Channel[];
  onClose: () => void;
}) {
  const [name, setName] = useState(webhook.name);
  const [channelId, setChannelId] = useState(webhook.channelId);
  const [change, setChange] = useState<SignatureChange>(webhook.signatureHeader ? 'keep' : 'off');
  const [header, setHeader] = useState(webhook.signatureHeader ?? EXAMPLE_HEADER);
  const [secret, setSecret] = useState('');
  const originallyOff = webhook.signatureHeader === null;
  const parsed = UpdateIncomingWebhookRequestSchema.safeParse({
    ...(name !== webhook.name ? { name } : {}),
    ...(channelId !== webhook.channelId ? { channelId } : {}),
    ...(change === 'set' ? { signature: { header, secret } } : {}),
    ...(change === 'off' && !originallyOff ? { signature: null } : {}),
  });
  const save = useApiMutation(
    () => {
      if (!parsed.success) {
        throw new Error(firstIssue(parsed.error));
      }
      return api.patch(`/v1/incoming-webhooks/${webhook.id}`, parsed.data, IncomingWebhookSchema);
    },
    [['incoming-webhooks', appId]],
    onClose,
  );
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Edit “{webhook.name}”</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <TextField
            size="small"
            label="Name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <TextField
            size="small"
            label="Incoming event"
            value={EVENT_TYPES[webhook.eventType].label}
            disabled
            helperText="The event type is fixed; create another webhook for a different event."
          />
          <ChannelSelect channels={channels} value={channelId} onChange={setChannelId} />
          <TextField
            select
            size="small"
            label="Body signature"
            value={change}
            onChange={(event) => {
              const next = SignatureChangeSchema.safeParse(event.target.value);
              if (next.success) {
                setChange(next.data);
              }
            }}
          >
            {!originallyOff && (
              <MenuItem value="keep">Keep verifying {webhook.signatureHeader}</MenuItem>
            )}
            <MenuItem value="set">
              {originallyOff ? 'Start verifying' : 'Change header or secret'}
            </MenuItem>
            <MenuItem value="off">
              {originallyOff ? 'Not verified (URL token only)' : 'Stop verifying'}
            </MenuItem>
          </TextField>
          {change === 'set' && (
            <SignatureFields
              header={header}
              secret={secret}
              onHeader={setHeader}
              onSecret={setSecret}
            />
          )}
          {change === 'off' && !originallyOff && (
            <Alert severity="warning">
              Calls will no longer need a signature; the URL token alone will authorize them.
            </Alert>
          )}
          <MutationError error={save.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="contained"
          disabled={!parsed.success || save.isPending}
          onClick={() => save.mutate(undefined)}
        >
          Save
        </Button>
      </DialogActions>
    </Dialog>
  );
}

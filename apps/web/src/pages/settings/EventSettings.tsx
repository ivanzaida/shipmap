import {
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  FormGroup,
  FormLabel,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import {
  CreateWebhookRequestSchema,
  UpdateWebhookRequestSchema,
  WebhookDeliverySchema,
  WebhookEndpointSchema,
  WebhookEventTypeSchema,
  WebhookSecretResponseSchema,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookEventTypeName,
} from '@shipmap/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { CursorTable } from '../CursorTable';

const EndpointList = z.array(WebhookEndpointSchema);
const ALL_EVENTS = WebhookEventTypeSchema.options;
const RELEASE_EVENTS = ALL_EVENTS.filter((type) => type.startsWith('release.'));
const ROLLOUT_EVENTS = ALL_EVENTS.filter((type) => type.startsWith('rollout.'));

const firstIssue = (error: z.ZodError): string => {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || 'value'}: ${issue.message}` : 'Invalid input';
};

const STATUS_COLOR: Record<WebhookDelivery['status'], 'default' | 'success' | 'error'> = {
  pending: 'default',
  delivered: 'success',
  failed: 'error',
};

export function EventSettings({ appId }: { appId: string }) {
  const key = ['webhooks', appId];
  const endpoints = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.get(`/v1/applications/${appId}/webhooks`, EndpointList, signal),
  });
  const [editing, setEditing] = useState<WebhookEndpoint | 'new' | null>(null);
  const [viewing, setViewing] = useState<WebhookEndpoint | null>(null);
  const [rotating, setRotating] = useState<WebhookEndpoint | null>(null);
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [pinged, setPinged] = useState<string | null>(null);

  const toggle = useApiMutation(
    (input: { id: string; enabled: boolean }) =>
      api.patch(`/v1/webhooks/${input.id}`, { enabled: input.enabled }, WebhookEndpointSchema),
    [key],
  );
  const ping = useApiMutation(
    (id: string) => api.post(`/v1/webhooks/${id}/ping`, {}, WebhookDeliverySchema),
    [['webhook-deliveries']],
    (delivery) => setPinged(delivery.id),
  );
  const rotate = useApiMutation(
    (id: string) => api.post(`/v1/webhooks/${id}/rotate-secret`, {}, WebhookSecretResponseSchema),
    [key],
    (result) => {
      setRotating(null);
      setSecret(result.secret);
    },
  );
  const remove = useApiMutation(
    (id: string) => api.send('DELETE', `/v1/webhooks/${id}`),
    [key],
    () => setDeleting(null),
  );

  return (
    <Stack spacing={2}>
      <Typography variant="body2" color="text.secondary">
        Shipmap sends release and rollout events to your URLs, signed with{' '}
        <code>Shipmap-Signature</code>, so a crash tool or chat can mark deploys and annotate
        rollouts. Failed deliveries are retried for about 22 hours.
      </Typography>
      <QueryState query={endpoints}>
        {(items) =>
          items.length === 0 ? (
            <Typography color="text.secondary">
              No event URLs yet. Add one to send release and rollout events to another tool.
            </Typography>
          ) : (
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>URL</TableCell>
                  <TableCell>Events</TableCell>
                  <TableCell>Enabled</TableCell>
                  <TableCell />
                </TableRow>
              </TableHead>
              <TableBody>
                {items.map((endpoint) => (
                  <TableRow key={endpoint.id}>
                    <TableCell sx={{ maxWidth: 320 }}>
                      <Typography
                        variant="body2"
                        sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}
                      >
                        {endpoint.url}
                      </Typography>
                      {endpoint.description && (
                        <Typography variant="caption" color="text.secondary">
                          {endpoint.description}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      <Tooltip title={endpoint.eventTypes.join(', ')}>
                        <Chip
                          size="small"
                          variant="outlined"
                          label={
                            endpoint.eventTypes.length === ALL_EVENTS.length
                              ? 'All events'
                              : `${endpoint.eventTypes.length} events`
                          }
                        />
                      </Tooltip>
                    </TableCell>
                    <TableCell>
                      <Switch
                        size="small"
                        checked={endpoint.enabled}
                        disabled={toggle.isPending}
                        slotProps={{ input: { 'aria-label': `Enable ${endpoint.url}` } }}
                        onChange={(event) =>
                          toggle.mutate({ id: endpoint.id, enabled: event.target.checked })
                        }
                      />
                    </TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      <Button size="small" onClick={() => setViewing(endpoint)}>
                        Deliveries
                      </Button>
                      <Button size="small" onClick={() => setEditing(endpoint)}>
                        Edit
                      </Button>
                      <Button size="small" onClick={() => setRotating(endpoint)}>
                        New secret
                      </Button>
                      <Button size="small" color="error" onClick={() => setDeleting(endpoint)}>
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
      <Button variant="outlined" sx={{ alignSelf: 'flex-start' }} onClick={() => setEditing('new')}>
        Send events to a URL
      </Button>
      <MutationError error={toggle.error ?? rotate.error ?? remove.error} />
      {editing && (
        <EndpointDialog
          appId={appId}
          endpoint={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onCreated={(created) => {
            setEditing(null);
            setSecret(created);
          }}
        />
      )}
      {viewing && (
        <DeliveriesDialog
          endpoint={viewing}
          pinging={ping.isPending}
          pinged={pinged}
          pingError={ping.error}
          onPing={() => ping.mutate(viewing.id)}
          onClose={() => {
            setViewing(null);
            setPinged(null);
            ping.reset();
          }}
        />
      )}
      <ConfirmDialog
        open={rotating !== null}
        title="Replace the signing secret?"
        confirmLabel="Replace secret"
        busy={rotate.isPending}
        onConfirm={() => rotating && rotate.mutate(rotating.id)}
        onClose={() => setRotating(null)}
      >
        Deliveries to {rotating?.url} are signed with the new secret from now on, including retries.
        Update the receiver right after, or it will reject them.
      </ConfirmDialog>
      <ConfirmDialog
        open={deleting !== null}
        title="Stop sending events?"
        confirmLabel="Delete"
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        onClose={() => setDeleting(null)}
      >
        {deleting?.url} gets no further events, and its delivery history is deleted.
      </ConfirmDialog>
      <SecretDialog
        secret={secret}
        title="Signing secret"
        description="Use it in the receiver to verify the Shipmap-Signature header (HMAC-SHA256 of the timestamp and body)."
        onClose={() => setSecret(null)}
      />
    </Stack>
  );
}

function EventGroup({
  label,
  events,
  selected,
  onChange,
}: {
  label: string;
  events: WebhookEventTypeName[];
  selected: WebhookEventTypeName[];
  onChange: (next: WebhookEventTypeName[]) => void;
}) {
  return (
    <Stack>
      <FormLabel sx={{ fontSize: 12 }}>{label}</FormLabel>
      <FormGroup row>
        {events.map((type) => (
          <FormControlLabel
            key={type}
            control={
              <Checkbox
                size="small"
                checked={selected.includes(type)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...selected, type]
                      : selected.filter((value) => value !== type),
                  )
                }
              />
            }
            label={<code>{type}</code>}
          />
        ))}
      </FormGroup>
    </Stack>
  );
}

function EndpointDialog({
  appId,
  endpoint,
  onClose,
  onCreated,
}: {
  appId: string;
  endpoint: WebhookEndpoint | null;
  onClose: () => void;
  onCreated: (secret: string) => void;
}) {
  const [url, setUrl] = useState(endpoint?.url ?? '');
  const [description, setDescription] = useState(endpoint?.description ?? '');
  const [events, setEvents] = useState<WebhookEventTypeName[]>(
    endpoint?.eventTypes ?? ['release.published', 'rollout.paused', 'rollout.completed'],
  );
  const ordered = ALL_EVENTS.filter((type) => events.includes(type));
  const created = CreateWebhookRequestSchema.safeParse({
    url,
    eventTypes: ordered,
    ...(description.trim() ? { description } : {}),
  });
  const updated = UpdateWebhookRequestSchema.safeParse({
    ...(endpoint && url !== endpoint.url ? { url } : {}),
    ...(endpoint && description !== (endpoint.description ?? '')
      ? { description: description.trim() ? description : null }
      : {}),
    ...(endpoint && ordered.join() !== endpoint.eventTypes.join() ? { eventTypes: ordered } : {}),
  });
  const parsed = endpoint ? updated : created;
  const save = useApiMutation(
    async () => {
      if (endpoint) {
        if (!updated.success) {
          throw new Error(firstIssue(updated.error));
        }
        await api.patch(`/v1/webhooks/${endpoint.id}`, updated.data, WebhookEndpointSchema);
        return null;
      }
      if (!created.success) {
        throw new Error(firstIssue(created.error));
      }
      const result = await api.post(
        `/v1/applications/${appId}/webhooks`,
        created.data,
        WebhookSecretResponseSchema,
      );
      return result.secret;
    },
    [['webhooks', appId]],
    (secret) => (secret === null ? onClose() : onCreated(secret)),
  );
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{endpoint ? 'Edit event URL' : 'Send events to a URL'}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <TextField
            size="small"
            label="URL"
            value={url}
            placeholder="https://hooks.example.com/shipmap"
            helperText="Public https only. Redirects are not followed."
            onChange={(event) => setUrl(event.target.value)}
            slotProps={{ htmlInput: { style: { fontFamily: 'monospace' } } }}
          />
          <TextField
            size="small"
            label="Description (optional)"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
          <EventGroup
            label="Release events"
            events={RELEASE_EVENTS}
            selected={events}
            onChange={setEvents}
          />
          <EventGroup
            label="Rollout events"
            events={ROLLOUT_EVENTS}
            selected={events}
            onChange={setEvents}
          />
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
          {endpoint ? 'Save' : 'Add URL'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function DeliveriesDialog({
  endpoint,
  pinging,
  pinged,
  pingError,
  onPing,
  onClose,
}: {
  endpoint: WebhookEndpoint;
  pinging: boolean;
  pinged: string | null;
  pingError: Error | null;
  onPing: () => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ fontFamily: 'monospace', wordBreak: 'break-all', fontSize: 16 }}>
        {endpoint.url}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
            <Button variant="outlined" size="small" disabled={pinging} onClick={onPing}>
              Send test event
            </Button>
            <Button
              size="small"
              onClick={() =>
                void queryClient.invalidateQueries({
                  queryKey: ['webhook-deliveries', endpoint.id],
                })
              }
            >
              Refresh
            </Button>
            {pinged && (
              <Typography variant="body2" color="text.secondary">
                Test event queued; the worker delivers it shortly.
              </Typography>
            )}
          </Stack>
          <MutationError error={pingError} />
          <CursorTable
            title="Deliveries"
            queryKey={['webhook-deliveries', endpoint.id]}
            path={`/v1/webhooks/${endpoint.id}/deliveries`}
            item={WebhookDeliverySchema}
            rowKey={(delivery) => delivery.id}
            columns={['Event', 'Status', 'Attempts', 'Last response', 'Next attempt', 'Created']}
            row={(delivery) => [
              <code key="event">{delivery.eventType}</code>,
              <Chip
                key="status"
                size="small"
                color={STATUS_COLOR[delivery.status]}
                label={delivery.status}
              />,
              delivery.attempts,
              delivery.lastError ??
                (delivery.lastStatusCode === null ? '—' : `HTTP ${delivery.lastStatusCode}`),
              formatDate(delivery.nextAttemptAt),
              formatDate(delivery.createdAt),
            ]}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}

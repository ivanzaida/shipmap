import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  FormControlLabel,
  IconButton,
  Link,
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
  CreateWebhookRequestSchema,
  UpdateWebhookRequestSchema,
  WebhookDeliverySchema,
  WebhookEndpointSchema,
  WebhookEventTypeSchema,
  WebhookSecretResponseSchema,
  pageSchema,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookEventTypeName,
} from '@shipmap/contracts';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Copy,
  Ellipsis,
  Plus,
  RefreshCw,
  Send,
  TriangleAlert,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { z } from 'zod';
import { api } from '../../api/client';
import { ConfirmDialog, MutationError, useApiMutation } from '../../components/mutation';
import { QueryState } from '../../components/status';
import { Eyebrow, Field, Mono, Panel, StatusBadge, type Tone } from '../../components/ui';
import { tokens } from '../../theme';
import { CursorTable } from '../CursorTable';
import { CodeBlock, DialogHeader, fromNow, maskUrl, shortWhen } from './parts';
import { SectionHeading } from './SectionHeading';

const EndpointList = z.array(WebhookEndpointSchema);
const DeliveryPage = pageSchema(WebhookDeliverySchema);
const ALL_EVENTS = WebhookEventTypeSchema.options;
const RELEASE_EVENTS = ALL_EVENTS.filter((type) => type.startsWith('release.'));
const ROLLOUT_EVENTS = ALL_EVENTS.filter((type) => type.startsWith('rollout.'));
/** Signed channel heads (ADR 0021): what a CI refresh job listens to. */
const HEAD_EVENTS = ALL_EVENTS.filter((type) => type.startsWith('channel_head.'));
/** Mirrors WEBHOOK_MAX_ATTEMPTS in @shipmap/domain (ADR 0011). */
const MAX_ATTEMPTS = 9;
const MAX_ENDPOINTS = 10;

const PRESETS: { label: string; events: WebhookEventTypeName[] }[] = [
  {
    label: 'Crash tool',
    events: [...RELEASE_EVENTS, 'rollout.started', 'rollout.completed'],
  },
  { label: 'Chat alerts', events: ['rollout.paused', 'rollout.completed', 'release.revoked'] },
  { label: 'Head refresh', events: [...HEAD_EVENTS] },
  { label: 'All', events: [...ALL_EVENTS] },
];

const firstIssue = (error: z.ZodError): string => {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || 'value'}: ${issue.message}` : 'Invalid input';
};

/** "release.* · rollout.started · completed" */
export function summarizeEvents(types: readonly WebhookEventTypeName[]): string {
  if (types.length === ALL_EVENTS.length) return 'all events';
  const parts: string[] = [];
  for (const [prefix, group] of [
    ['release', RELEASE_EVENTS],
    ['rollout', ROLLOUT_EVENTS],
    ['channel_head', HEAD_EVENTS],
  ] as const) {
    const chosen = group.filter((type) => types.includes(type));
    if (chosen.length === 0) continue;
    if (chosen.length === group.length) {
      parts.push(`${prefix}.*`);
    } else {
      chosen.forEach((type, index) =>
        parts.push(index === 0 ? type : (type.split('.')[1] ?? type)),
      );
    }
  }
  return parts.join(' · ');
}

function deliveryLook(delivery: WebhookDelivery | undefined): {
  icon: ReactNode;
  text: string;
  color: string;
  sub: string;
} {
  if (!delivery) {
    return {
      icon: <CircleDashed size={14} color={tokens.textTertiary} />,
      text: 'Nothing sent yet',
      color: tokens.textSecondary,
      sub: '',
    };
  }
  const response =
    delivery.lastError ??
    (delivery.lastStatusCode === null ? 'no response' : `HTTP ${delivery.lastStatusCode}`);
  if (delivery.status === 'delivered') {
    return {
      icon: <CircleCheck size={14} color={tokens.success} />,
      text: `Delivered · ${delivery.lastStatusCode ?? ''}`.trim(),
      color: tokens.ink,
      sub: `${delivery.eventType} · ${shortWhen(delivery.createdAt)}`,
    };
  }
  if (delivery.status === 'failed') {
    return {
      icon: <CircleAlert size={14} color={tokens.danger} />,
      text: `Failed · ${response}`,
      color: tokens.danger,
      sub: `${delivery.eventType} · gave up after ${delivery.attempts} attempts`,
    };
  }
  return {
    icon: <RefreshCw size={14} color={tokens.warning} />,
    text: delivery.attempts === 0 ? 'Queued' : `Retrying · ${response}`,
    color: tokens.warning,
    sub:
      delivery.attempts === 0
        ? delivery.eventType
        : `attempt ${delivery.attempts} of ${MAX_ATTEMPTS}${delivery.nextAttemptAt ? ` · next ${fromNow(delivery.nextAttemptAt)}` : ''}`,
  };
}

export function EventSettings({
  appId,
  onOpen,
}: {
  appId: string;
  onOpen: (endpoint: WebhookEndpoint) => void;
}) {
  const key = ['webhooks', appId];
  const endpoints = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.get(`/v1/applications/${appId}/webhooks`, EndpointList, signal),
  });
  const items = endpoints.data ?? [];
  const latest = useQueries({
    queries: items.map((endpoint) => ({
      queryKey: ['webhook-deliveries', endpoint.id, 'latest'],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/webhooks/${endpoint.id}/deliveries?limit=1`, DeliveryPage, signal),
    })),
  });
  const [editing, setEditing] = useState<WebhookEndpoint | 'new' | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; endpoint: WebhookEndpoint } | null>(null);
  const [rotating, setRotating] = useState<WebhookEndpoint | null>(null);
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const [secret, setSecret] = useState<{ name: string; secret: string } | null>(null);

  const toggle = useApiMutation(
    (input: { id: string; enabled: boolean }) =>
      api.patch(`/v1/webhooks/${input.id}`, { enabled: input.enabled }, WebhookEndpointSchema),
    [key],
  );
  const rotate = useApiMutation(
    (id: string) => api.post(`/v1/webhooks/${id}/rotate-secret`, {}, WebhookSecretResponseSchema),
    [key],
    (result) => {
      setRotating(null);
      setSecret({
        name: result.endpoint.description ?? maskUrl(result.endpoint.url),
        secret: result.secret,
      });
    },
  );
  const remove = useApiMutation(
    (id: string) => api.send('DELETE', `/v1/webhooks/${id}`),
    [key],
    () => setDeleting(null),
  );
  const close = () => setMenu(null);

  return (
    <Stack spacing={1.75}>
      <SectionHeading
        title="Events"
        help="Shipmap sends signed events about releases and rollouts to these URLs — for example so a crash tool or chat knows what shipped where. These are outgoing webhooks."
        action={
          <Button
            variant="contained"
            startIcon={<Plus />}
            disabled={items.length >= MAX_ENDPOINTS}
            onClick={() => setEditing('new')}
          >
            Send events to a URL
          </Button>
        }
      />
      <QueryState query={endpoints}>
        {() => (
          <Panel>
            {items.length === 0 ? (
              <Typography sx={{ px: 2.5, py: 2.5, color: tokens.textSecondary }}>
                No event URLs yet. Add one to tell another tool what shipped where.
              </Typography>
            ) : (
              <Table
                sx={{
                  tableLayout: 'fixed',
                  '& td:first-of-type, & th:first-of-type': { pl: '20px' },
                  '& td:last-of-type, & th:last-of-type': { pr: '14px', pl: 0 },
                }}
              >
                <TableHead>
                  <TableRow>
                    <TableCell>Endpoint</TableCell>
                    <TableCell sx={{ width: 210 }}>Events</TableCell>
                    <TableCell sx={{ width: 110 }}>Status</TableCell>
                    <TableCell sx={{ width: 240 }}>Last delivery</TableCell>
                    <TableCell sx={{ width: 46 }} />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {items.map((endpoint, index) => {
                    const look = deliveryLook(latest[index]?.data?.items[0]);
                    return (
                      <TableRow
                        key={endpoint.id}
                        hover
                        onClick={() => onOpen(endpoint)}
                        sx={{ height: 62, cursor: 'pointer' }}
                      >
                        <TableCell sx={{ wordBreak: 'break-all' }}>
                          <Stack spacing={0.375}>
                            {endpoint.description ? (
                              <>
                                <Typography sx={{ fontWeight: 600 }}>
                                  {endpoint.description}
                                </Typography>
                                <Mono size={11} color={tokens.textTertiary}>
                                  {maskUrl(endpoint.url)}
                                </Mono>
                              </>
                            ) : (
                              <Mono size={12} weight={500}>
                                {maskUrl(endpoint.url)}
                              </Mono>
                            )}
                          </Stack>
                        </TableCell>
                        <TableCell>
                          <Stack spacing={0.25}>
                            <Typography sx={{ fontSize: 12, fontWeight: 500 }}>
                              {endpoint.eventTypes.length} events
                            </Typography>
                            <Mono size={10} color={tokens.textTertiary}>
                              <span style={{ whiteSpace: 'nowrap' }}>
                                {summarizeEvents(endpoint.eventTypes)}
                              </span>
                            </Mono>
                          </Stack>
                        </TableCell>
                        <TableCell>
                          {endpoint.enabled ? (
                            <StatusBadge tone="success" label="enabled" />
                          ) : (
                            <StatusBadge tone="neutral" label="disabled" />
                          )}
                        </TableCell>
                        <TableCell>
                          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                            {look.icon}
                            <Stack spacing={0.25}>
                              <Typography sx={{ fontSize: 12, color: look.color }}>
                                {look.text}
                              </Typography>
                              {look.sub && (
                                <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
                                  {look.sub}
                                </Typography>
                              )}
                            </Stack>
                          </Stack>
                        </TableCell>
                        <TableCell align="right">
                          <IconButton
                            size="small"
                            aria-label={`Actions for ${endpoint.description ?? maskUrl(endpoint.url)}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              setMenu({ anchor: event.currentTarget, endpoint });
                            }}
                          >
                            <Ellipsis size={16} />
                          </IconButton>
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
      <MutationError error={toggle.error ?? rotate.error ?? remove.error} />

      <Menu anchorEl={menu?.anchor} open={menu !== null} onClose={close}>
        {menu && [
          <MenuItem
            key="deliveries"
            onClick={() => {
              onOpen(menu.endpoint);
              close();
            }}
          >
            Deliveries
          </MenuItem>,
          <MenuItem
            key="edit"
            onClick={() => {
              setEditing(menu.endpoint);
              close();
            }}
          >
            Edit
          </MenuItem>,
          <MenuItem
            key="toggle"
            onClick={() => {
              toggle.mutate({ id: menu.endpoint.id, enabled: !menu.endpoint.enabled });
              close();
            }}
          >
            {menu.endpoint.enabled ? 'Disable' : 'Enable'}
          </MenuItem>,
          <MenuItem
            key="rotate"
            onClick={() => {
              setRotating(menu.endpoint);
              close();
            }}
          >
            New secret…
          </MenuItem>,
          <MenuItem
            key="delete"
            sx={{ color: tokens.danger }}
            onClick={() => {
              setDeleting(menu.endpoint);
              close();
            }}
          >
            Delete…
          </MenuItem>,
        ]}
      </Menu>

      {editing && (
        <EndpointDialog
          appId={appId}
          endpoint={editing === 'new' ? null : editing}
          used={items.length}
          onClose={() => setEditing(null)}
          onCreated={(created) => {
            setEditing(null);
            setSecret(created);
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
        Deliveries to {rotating ? maskUrl(rotating.url) : ''} are signed with the new secret from
        now on, including retries. Update the receiver right after, or it will reject them.
      </ConfirmDialog>
      <ConfirmDialog
        open={deleting !== null}
        title="Stop sending events?"
        confirmLabel="Delete"
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
        onClose={() => setDeleting(null)}
      >
        {deleting ? maskUrl(deleting.url) : ''} gets no further events, and its delivery history is
        deleted.
      </ConfirmDialog>
      {secret && <SecretDialog {...secret} onClose={() => setSecret(null)} />}
    </Stack>
  );
}

function SecretDialog({
  name,
  secret,
  onClose,
}: {
  name: string;
  secret: string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 600 } } }}>
      <DialogHeader
        title="Copy the signing secret"
        summary={`${name}: this is the only time the secret is shown; rotate it if it is lost.`}
      />
      <DialogContent>
        <Stack spacing={2.5} sx={{ pt: 1 }}>
          <Stack
            direction="row"
            sx={{ border: `1px solid ${tokens.borderStrong}`, bgcolor: tokens.surfaceSunken }}
          >
            <Box sx={{ flexGrow: 1, px: 1.5, py: 1.125, minWidth: 0, wordBreak: 'break-all' }}>
              <Mono size={12}>{secret}</Mono>
            </Box>
            <Button
              startIcon={<Copy />}
              onClick={() =>
                void navigator.clipboard?.writeText(secret).then(() => setCopied(true))
              }
              sx={{ borderLeft: `1px solid ${tokens.borderStrong}` }}
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </Stack>
          <Stack spacing={0.75}>
            <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.textSecondary }}>
              Verify every delivery
            </Typography>
            <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
              Compute HMAC-SHA256 of <code>{'"<t>.<raw body>"'}</code> with the secret and compare
              it with <code>v1</code> in constant time. Reject <code>t</code> older than 5 minutes
              and deduplicate by <code>Shipmap-Delivery</code>.
            </Typography>
          </Stack>
          <CodeBlock
            lines={[
              'Shipmap-Event: release.published',
              'Shipmap-Delivery: <delivery id, kept across retries>',
              'Shipmap-Signature: t=<unix seconds>,v1=<hex hmac>',
            ]}
          />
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
    <Stack spacing={0.5}>
      <Eyebrow>{label}</Eyebrow>
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)' }}>
        {events.map((type) => (
          <FormControlLabel
            key={type}
            sx={{ mr: 0 }}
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
            label={<Mono size={12}>{type}</Mono>}
          />
        ))}
      </Box>
    </Stack>
  );
}

function EndpointDialog({
  appId,
  endpoint,
  used,
  onClose,
  onCreated,
}: {
  appId: string;
  endpoint: WebhookEndpoint | null;
  used: number;
  onClose: () => void;
  onCreated: (secret: { name: string; secret: string }) => void;
}) {
  const [url, setUrl] = useState(endpoint?.url ?? '');
  const [description, setDescription] = useState(endpoint?.description ?? '');
  const [events, setEvents] = useState<WebhookEventTypeName[]>(
    endpoint?.eventTypes ?? PRESETS[0]?.events ?? [],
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
      return api.post(
        `/v1/applications/${appId}/webhooks`,
        created.data,
        WebhookSecretResponseSchema,
      );
    },
    [['webhooks', appId]],
    (result) =>
      result === null
        ? onClose()
        : onCreated({
            name: result.endpoint.description ?? maskUrl(result.endpoint.url),
            secret: result.secret,
          }),
  );
  const preset = PRESETS.find(
    (item) =>
      item.events.length === ordered.length && item.events.every((e) => ordered.includes(e)),
  );
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 600 } } }}>
      <DialogHeader
        title={endpoint ? 'Edit event URL' : 'Send events to a URL'}
        summary="Shipmap will POST signed JSON to this URL when the events you pick happen in this application (an outgoing webhook)."
      />
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Field
            label="Endpoint URL"
            value={url}
            placeholder="https://hooks.example.com/shipmap"
            autoFocus={!endpoint}
            help="Public https only; redirects are not followed. Treated as a secret: the path is masked in lists and never written to the audit log."
            onChange={(event) => setUrl(event.target.value)}
            slotProps={{ htmlInput: { style: { fontFamily: tokens.fontData } } }}
          />
          <Field
            label="Name (optional)"
            value={description}
            placeholder="Sentry release tracking"
            onChange={(event) => setDescription(event.target.value)}
          />
          <Stack spacing={1.25}>
            <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
                Events
              </Typography>
              <Stack direction="row" spacing={0.5}>
                {PRESETS.map((item) => (
                  <Button
                    key={item.label}
                    size="small"
                    variant={preset === item ? 'contained' : 'outlined'}
                    onClick={() => setEvents([...item.events])}
                  >
                    {item.label}
                  </Button>
                ))}
              </Stack>
            </Stack>
            <Box sx={{ border: `1px solid ${tokens.border}`, px: 1.75, py: 1.25 }}>
              <Stack spacing={1.25}>
                <EventGroup
                  label="Releases"
                  events={RELEASE_EVENTS}
                  selected={events}
                  onChange={setEvents}
                />
                <EventGroup
                  label="Rollouts"
                  events={ROLLOUT_EVENTS}
                  selected={events}
                  onChange={setEvents}
                />
                <EventGroup
                  label="Signed channel heads"
                  events={HEAD_EVENTS}
                  selected={events}
                  onChange={setEvents}
                />
              </Stack>
            </Box>
          </Stack>
          <MutationError error={save.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Typography sx={{ flexGrow: 1, fontSize: 12, color: tokens.textSecondary }}>
          {ordered.length} events selected
          {endpoint ? '' : ` · ${used} of ${MAX_ENDPOINTS} event URLs used`}
        </Typography>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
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

const DELIVERY_TONE: Record<WebhookDelivery['status'], Tone> = {
  pending: 'warning',
  delivered: 'success',
  failed: 'danger',
};

/** Delivery history of one event URL (a sub-page of Integrations). */
export function DeliveriesView({
  endpoint,
  onBack,
}: {
  endpoint: WebhookEndpoint;
  onBack: () => void;
}) {
  const queryClient = useQueryClient();
  const latest = useQuery({
    queryKey: ['webhook-deliveries', endpoint.id, 'latest'],
    queryFn: ({ signal }) =>
      api.get(`/v1/webhooks/${endpoint.id}/deliveries?limit=1`, DeliveryPage, signal),
  });
  const ping = useApiMutation(
    () => api.post(`/v1/webhooks/${endpoint.id}/ping`, {}, WebhookDeliverySchema),
    [['webhook-deliveries', endpoint.id]],
  );
  const refresh = () =>
    void queryClient.invalidateQueries({ queryKey: ['webhook-deliveries', endpoint.id] });
  const last = latest.data?.items[0];
  const failing = last && last.status !== 'delivered' && last.attempts > 0;

  return (
    <Stack spacing={2.5}>
      <Link
        component="button"
        onClick={onBack}
        sx={{
          alignSelf: 'flex-start',
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          fontSize: 12,
          color: tokens.textSecondary,
          textDecoration: 'none',
        }}
      >
        <ArrowLeft size={14} /> Integrations
      </Link>
      <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <Stack spacing={0.5}>
          <Typography sx={{ fontSize: 18, fontWeight: 600 }}>
            {endpoint.description || maskUrl(endpoint.url)}
          </Typography>
          <Mono color={tokens.textSecondary}>{endpoint.url}</Mono>
          <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
            {endpoint.eventTypes.length === ALL_EVENTS.length
              ? `All ${ALL_EVENTS.length} events`
              : `${endpoint.eventTypes.length} events: ${summarizeEvents(endpoint.eventTypes)}`}{' '}
            · added {shortWhen(endpoint.createdAt)}
            {endpoint.enabled ? '' : ' · disabled'}
          </Typography>
        </Stack>
        <Stack direction="row" spacing={1}>
          <Button variant="outlined" startIcon={<RefreshCw />} onClick={refresh}>
            Refresh
          </Button>
          <Button
            variant="outlined"
            startIcon={<Send />}
            disabled={ping.isPending || !endpoint.enabled}
            onClick={() => ping.mutate(undefined)}
          >
            Send test event
          </Button>
        </Stack>
      </Stack>
      {failing && (
        <Alert severity="warning" icon={<TriangleAlert size={16} />}>
          The receiver last answered{' '}
          {last.lastError ??
            (last.lastStatusCode === null ? 'nothing' : `HTTP ${last.lastStatusCode}`)}
          . Shipmap tries each delivery up to {MAX_ATTEMPTS} times over about 22 hours, then marks
          it failed; nothing is resent after that.
        </Alert>
      )}
      {ping.isSuccess && (
        <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
          Test event queued; the worker delivers it shortly. Refresh to see the result.
        </Typography>
      )}
      <MutationError error={ping.error} />
      <CursorTable
        queryKey={['webhook-deliveries', endpoint.id, 'all']}
        path={`/v1/webhooks/${endpoint.id}/deliveries`}
        item={WebhookDeliverySchema}
        rowKey={(delivery) => delivery.id}
        columns={['Event', 'Status', 'Attempts', 'Last response', 'Next attempt', 'Created']}
        row={(delivery) => [
          <Mono key="event" size={12}>
            {delivery.eventType}
          </Mono>,
          <StatusBadge
            key="status"
            tone={DELIVERY_TONE[delivery.status]}
            label={delivery.status}
          />,
          <Mono key="attempts" color={tokens.textSecondary}>
            {delivery.attempts} / {MAX_ATTEMPTS}
          </Mono>,
          <Mono key="response" color={tokens.textSecondary}>
            {delivery.lastError ??
              (delivery.lastStatusCode === null ? '—' : `HTTP ${delivery.lastStatusCode}`)}
          </Mono>,
          <Mono key="next" color={tokens.textSecondary}>
            {delivery.status === 'pending' && delivery.nextAttemptAt
              ? fromNow(delivery.nextAttemptAt)
              : '—'}
          </Mono>,
          <Mono key="created" color={tokens.textSecondary}>
            {shortWhen(delivery.createdAt)}
          </Mono>,
        ]}
      />
      <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
        Delivery history is kept for 30 days by default (WEBHOOK_DELIVERY_RETENTION_DAYS). Each
        delivery keeps its Shipmap-Delivery id across retries, so receivers can drop duplicates.
      </Typography>
    </Stack>
  );
}

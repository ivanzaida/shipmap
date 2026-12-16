import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  IconButton,
  Menu,
  MenuItem,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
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
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import {
  CircleAlert,
  CircleDashed,
  CirclePause,
  CircleSlash,
  Copy,
  Ellipsis,
  Pause,
  Plus,
} from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { api } from '../../api/client';
import { ConfirmDialog, MutationError, useApiMutation } from '../../components/mutation';
import { QueryState } from '../../components/status';
import { Field, Mono, Panel, StatusBadge } from '../../components/ui';
import { tokens } from '../../theme';
import { CodeBlock, DialogHeader, shortWhen } from './parts';
import { SectionHeading } from './SectionHeading';

const IncomingWebhookList = z.array(IncomingWebhookSchema);
const ChannelPage = pageSchema(ChannelSchema);
const SignatureChangeSchema = z.enum(['keep', 'set', 'off']);
type SignatureChange = z.infer<typeof SignatureChangeSchema>;

/** What each typed event does; the action is fixed per type (ADR 0011). */
const EVENT_LABEL: Record<IncomingEventTypeName, string> = { crash_spike: 'Crash spike' };
const EXAMPLE_HEADER = 'Sentry-Hook-Signature';

const firstIssue = (error: z.ZodError): string => {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || 'value'}: ${issue.message}` : 'Invalid input';
};

function LastCall({ hook }: { hook: IncomingWebhook }) {
  const result = hook.lastResult;
  const look =
    result === 'paused'
      ? { icon: <CirclePause size={14} color={tokens.warning} />, text: 'Paused the rollout' }
      : result === 'already_paused'
        ? { icon: <CirclePause size={14} color={tokens.textSecondary} />, text: 'Already paused' }
        : result === 'no_running_rollout'
          ? {
              icon: <CircleSlash size={14} color={tokens.textSecondary} />,
              text: 'No running rollout',
            }
          : result === 'rejected_signature'
            ? {
                icon: <CircleAlert size={14} color={tokens.danger} />,
                text: 'Rejected: bad signature',
              }
            : {
                icon: <CircleDashed size={14} color={tokens.textTertiary} />,
                text: 'Never called',
              };
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
      {look.icon}
      <Stack spacing={0.25}>
        <Typography
          sx={{
            fontSize: 12,
            color:
              result === 'rejected_signature'
                ? tokens.danger
                : result
                  ? tokens.ink
                  : tokens.textSecondary,
          }}
        >
          {look.text}
        </Typography>
        <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
          {hook.lastCalledAt
            ? shortWhen(hook.lastCalledAt)
            : `created ${shortWhen(hook.createdAt)}`}
        </Typography>
      </Stack>
    </Stack>
  );
}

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
  const channelSlug = (id: string) => channelList.find((c) => c.id === id)?.slug ?? 'a channel';

  const [creating, setCreating] = useState(false);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; hook: IncomingWebhook } | null>(null);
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
      // The dashboard is served from the same origin as /v1 (docs/operations.md).
      setUrl(`${window.location.origin}${result.path}`);
    },
  );
  const remove = useApiMutation(
    (id: string) => api.send('DELETE', `/v1/incoming-webhooks/${id}`),
    [key],
    () => setDeleting(null),
  );
  const close = () => setMenu(null);

  return (
    <Stack spacing={1.75}>
      <SectionHeading
        title="Incoming webhooks"
        help="Paste a URL from here into your crash tool's alert. When the alert fires, Shipmap pauses the running rollout of the chosen channel. The alert's body is ignored and never stored."
        action={
          <Button
            variant="contained"
            startIcon={<Plus />}
            disabled={channelList.length === 0}
            onClick={() => setCreating(true)}
          >
            Add incoming webhook
          </Button>
        }
      />
      <QueryState query={webhooks}>
        {(items) => (
          <Panel>
            {items.length === 0 ? (
              <Typography sx={{ px: 2.5, py: 2.5, color: tokens.textSecondary }}>
                No incoming webhooks yet. Add one and paste its URL into your crash tool's alert.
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
                    <TableCell>Name</TableCell>
                    <TableCell sx={{ width: 230 }}>Event → action</TableCell>
                    <TableCell sx={{ width: 170 }}>Verification</TableCell>
                    <TableCell sx={{ width: 240 }}>Last call</TableCell>
                    <TableCell sx={{ width: 46 }} />
                  </TableRow>
                </TableHead>
                <TableBody>
                  {items.map((hook) => (
                    <TableRow key={hook.id} sx={{ height: 58, opacity: hook.enabled ? 1 : 0.6 }}>
                      <TableCell>
                        <Stack spacing={0.375}>
                          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                            <Typography sx={{ fontWeight: 600 }}>{hook.name}</Typography>
                            {!hook.enabled && <StatusBadge tone="neutral" label="disabled" />}
                          </Stack>
                          <Mono size={11} color={tokens.textTertiary}>
                            …/v1/hooks/in/whin_••••
                          </Mono>
                        </Stack>
                      </TableCell>
                      <TableCell>
                        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                          <Pause size={14} color={tokens.textSecondary} />
                          <Typography sx={{ fontSize: 12 }}>
                            {EVENT_LABEL[hook.eventType]} → pause {channelSlug(hook.channelId)}
                          </Typography>
                        </Stack>
                      </TableCell>
                      <TableCell>
                        {hook.signatureHeader ? (
                          <StatusBadge tone="success" label={`HMAC · ${hook.signatureHeader}`} />
                        ) : (
                          <StatusBadge tone="neutral" label="URL token only" />
                        )}
                      </TableCell>
                      <TableCell>
                        <LastCall hook={hook} />
                      </TableCell>
                      <TableCell align="right">
                        <IconButton
                          size="small"
                          aria-label={`Actions for ${hook.name}`}
                          onClick={(event) => setMenu({ anchor: event.currentTarget, hook })}
                        >
                          <Ellipsis size={16} />
                        </IconButton>
                      </TableCell>
                    </TableRow>
                  ))}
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
            key="edit"
            onClick={() => {
              setEditing(menu.hook);
              close();
            }}
          >
            Edit
          </MenuItem>,
          <MenuItem
            key="toggle"
            onClick={() => {
              toggle.mutate({ id: menu.hook.id, enabled: !menu.hook.enabled });
              close();
            }}
          >
            {menu.hook.enabled ? 'Disable' : 'Enable'}
          </MenuItem>,
          <MenuItem
            key="rotate"
            onClick={() => {
              setRotating(menu.hook);
              close();
            }}
          >
            New URL…
          </MenuItem>,
          <MenuItem
            key="delete"
            sx={{ color: tokens.danger }}
            onClick={() => {
              setDeleting(menu.hook);
              close();
            }}
          >
            Delete…
          </MenuItem>,
        ]}
      </Menu>

      {creating && (
        <CreateIncomingDialog
          appId={appId}
          channels={channelList}
          onClose={() => setCreating(false)}
          onCreated={(path) => {
            setCreating(false);
            setUrl(`${window.location.origin}${path}`);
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
      {url && <UrlDialog url={url} onClose={() => setUrl(null)} />}
    </Stack>
  );
}

/** Shows the full URL exactly once, with what the crash tool must do. */
function UrlDialog({ url, onClose }: { url: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 600 } } }}>
      <DialogHeader
        title="Copy the incoming webhook URL"
        summary="Paste it as the webhook URL of your crash tool's alert. It is shown only now; rotate it if it is lost or leaked."
      />
      <DialogContent>
        <Stack spacing={2.5} sx={{ pt: 1 }}>
          <Stack
            direction="row"
            sx={{ border: `1px solid ${tokens.borderStrong}`, bgcolor: tokens.surfaceSunken }}
          >
            <Box sx={{ flexGrow: 1, px: 1.5, py: 1.125, minWidth: 0, wordBreak: 'break-all' }}>
              <Mono size={12}>{url}</Mono>
            </Box>
            <Button
              startIcon={<Copy />}
              onClick={() => void navigator.clipboard?.writeText(url).then(() => setCopied(true))}
              sx={{ borderLeft: `1px solid ${tokens.borderStrong}` }}
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </Stack>
          <Stack spacing={1.25}>
            <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.textSecondary }}>
              In your crash tool (for example a Sentry alert)
            </Typography>
            {[
              "Use this URL as the webhook of the alert that fires on a crash spike; the tool's own threshold decides when.",
              'If signature verification is on, the tool must sign the body with the same secret in the same header.',
              'Send a test notification: the last call here should read Paused the rollout or No running rollout.',
            ].map((text, index) => (
              <Stack key={text} direction="row" spacing={1.25}>
                <Box
                  sx={{
                    width: 20,
                    height: 20,
                    flexShrink: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    border: `1px solid ${tokens.borderStrong}`,
                  }}
                >
                  <Mono size={11} color={tokens.textSecondary}>
                    {index + 1}
                  </Mono>
                </Box>
                <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>{text}</Typography>
              </Stack>
            ))}
          </Stack>
          <CodeBlock
            lines={[
              '# What the crash tool gets back',
              '200 { "eventType": "crash_spike", "result": "paused" }',
              '200 { …, "result": "already_paused" | "no_running_rollout" }',
              '401 bad signature · 404 unknown or disabled URL',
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
      <Field
        label="Signature header"
        value={header}
        placeholder={EXAMPLE_HEADER}
        help={`Header carrying the hex HMAC-SHA256 of the raw body, e.g. ${EXAMPLE_HEADER}.`}
        onChange={(event) => onHeader(event.target.value)}
        slotProps={{ htmlInput: { style: { fontFamily: tokens.fontData } } }}
      />
      <Field
        label="Shared secret"
        type="password"
        autoComplete="off"
        value={secret}
        help="The same secret the tool signs with (8–256 characters). It is never shown again."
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
    <Field
      select
      label="Action: pause the running rollout in"
      value={value}
      help="Pausing stops expansion only; installations already eligible can still get the release."
      onChange={(event) => onChange(event.target.value)}
    >
      {channels.map((channel) => (
        <MenuItem key={channel.id} value={channel.id}>
          {channel.name} ({channel.slug})
        </MenuItem>
      ))}
    </Field>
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
  onCreated: (path: string) => void;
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
    (result) => onCreated(result.path),
  );
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 520 } } }}>
      <DialogHeader
        title="Add incoming webhook"
        summary="Shipmap gives you a URL for your crash tool's alert. Calling it can do exactly one thing: pause a channel's running rollout."
      />
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Field
            label="Name"
            value={name}
            placeholder="Sentry crash spike"
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <Field
            select
            label="Incoming event"
            value={eventType}
            help="Your tool decides when a crash spike happened (its own threshold, e.g. crash-free sessions below 95%). Each event type has one fixed action."
            onChange={(event) => {
              const next = IncomingEventTypeSchema.safeParse(event.target.value);
              if (next.success) {
                setEventType(next.data);
              }
            }}
          >
            {IncomingEventTypeSchema.options.map((value) => (
              <MenuItem key={value} value={value} sx={{ gap: 1 }}>
                {EVENT_LABEL[value]}
                <Mono size={11} color={tokens.textTertiary}>
                  {value}
                </Mono>
              </MenuItem>
            ))}
          </Field>
          <ChannelSelect channels={channels} value={channelId} onChange={setChannelId} />
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'flex-start' }}>
            <Switch
              size="small"
              checked={verify}
              onChange={(event) => setVerify(event.target.checked)}
              slotProps={{ input: { 'aria-label': 'Verify a body signature' } }}
            />
            <Stack spacing={0.25}>
              <Typography sx={{ fontWeight: 500 }}>Verify a body signature</Typography>
              <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
                Calls must carry the hex HMAC-SHA256 of the raw body in the header below. Sentry,
                for example, sends it as Sentry-Hook-Signature. Without it, the URL token alone
                authorizes the call.
              </Typography>
            </Stack>
          </Stack>
          {verify && (
            <SignatureFields
              header={header}
              secret={secret}
              onHeader={setHeader}
              onSecret={setSecret}
            />
          )}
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
          Create URL
        </Button>
      </DialogActions>
    </Dialog>
  );
}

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
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 520 } } }}>
      <DialogHeader title={`Edit “${webhook.name}”`} />
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Field label="Name" value={name} onChange={(event) => setName(event.target.value)} />
          <Field
            label="Incoming event"
            value={EVENT_LABEL[webhook.eventType]}
            disabled
            help="The event type is fixed; add another webhook for a different event."
          />
          <ChannelSelect channels={channels} value={channelId} onChange={setChannelId} />
          <Field
            select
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
          </Field>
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
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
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

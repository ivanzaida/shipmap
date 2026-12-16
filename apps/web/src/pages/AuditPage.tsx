import {
  Box,
  Button,
  Link,
  ListSubheader,
  MenuItem,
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
  AuditEntrySchema,
  ChannelSchema,
  IncomingWebhookSchema,
  MemberSchema,
  pageSchema,
  type Application,
  type AuditEntry,
} from '@shipmap/contracts';
import { useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronUp, KeyRound, Webhook, Workflow, X } from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { api } from '../api/client';
import { QueryState } from '../components/status';
import { useToast } from '../components/toast';
import { Mono, PageBody, PageHeader, Panel, initials } from '../components/ui';
import { tokens } from '../theme';
import {
  ACTIONS,
  AREAS,
  actorOf,
  applicationOf,
  describe,
  detailFields,
  short,
  type AuditNames,
} from './audit/describe';
import { CodeBlock, dayMonthTime, settingsTableSx } from './settings/parts';

const AuditPageSchema = pageSchema(AuditEntrySchema);
const MemberPage = pageSchema(MemberSchema);
const ChannelPage = pageSchema(ChannelSchema);
const ApiKeyPage = pageSchema(ApiKeySchema);
const IncomingList = z.array(IncomingWebhookSchema);
const PAGE_SIZE = 50;

const ACTOR_TYPES = [
  { value: 'user', label: 'People' },
  { value: 'api_key', label: 'CI API keys' },
  { value: 'incoming_webhook', label: 'Incoming webhooks' },
  { value: 'system', label: 'Shipmap' },
] as const;

const AREA_LABEL = new Map(AREAS.map((area) => [area.resourceType, area.label]));

/** "4 min ago", "3 h ago", "yesterday", "41 days ago". */
function timeAgo(value: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

function FilterSelect({
  label,
  value,
  onChange,
  width,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  width: number;
  children: ReactNode;
}) {
  return (
    <TextField
      select
      size="small"
      hiddenLabel
      value={value}
      onChange={(event) => onChange(event.target.value)}
      sx={{ width }}
      slotProps={{ htmlInput: { 'aria-label': label }, select: { displayEmpty: true } }}
    >
      {children}
    </TextField>
  );
}

function Chip({ label, id, onRemove }: { label: string; id?: string; onRemove: () => void }) {
  return (
    <Stack
      direction="row"
      spacing={0.75}
      sx={{ alignItems: 'center', bgcolor: tokens.accentSoft, pl: 1.25, pr: 0.5, py: '3px' }}
    >
      <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.accent }}>{label}</Typography>
      {id && (
        <Mono size={11} color={tokens.accent}>
          {id}
        </Mono>
      )}
      <Box
        component="button"
        type="button"
        aria-label={`Remove filter ${label}`}
        onClick={onRemove}
        sx={{
          display: 'flex',
          border: 0,
          bgcolor: 'transparent',
          color: tokens.accent,
          cursor: 'pointer',
          p: 0.25,
        }}
      >
        <X size={12} />
      </Box>
    </Stack>
  );
}

function Avatar({ kind, name }: { kind: ReturnType<typeof actorOf>['kind']; name: string }) {
  const person = kind === 'user' || kind === 'you';
  const Icon = kind === 'api_key' ? KeyRound : kind === 'incoming_webhook' ? Webhook : Workflow;
  return (
    <Box
      sx={{
        width: 28,
        height: 28,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        bgcolor: kind === 'you' ? tokens.ink : person ? tokens.surfaceSunken : tokens.accentSoft,
        color: kind === 'you' ? '#FFFFFF' : person ? tokens.textSecondary : tokens.accent,
        fontSize: 11,
        fontWeight: 600,
      }}
    >
      {person ? name === 'Former member' ? '?' : initials(name) : <Icon size={14} />}
    </Box>
  );
}

export function AuditPage({
  orgId,
  orgName,
  applications,
  currentUserId,
}: {
  orgId: string;
  orgName: string;
  applications: Application[];
  currentUserId: string;
}) {
  const toast = useToast();
  const [actorType, setActorType] = useState('');
  const [area, setArea] = useState('');
  const [action, setAction] = useState('');
  const [actor, setActor] = useState<{ id: string; name: string } | null>(null);
  const [resource, setResource] = useState<{ id: string; type: string } | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());

  // Names for IDs: the members, and each application's channels, keys and incoming webhooks.
  const members = useQuery({
    queryKey: ['members', orgId],
    queryFn: ({ signal }) =>
      api.get(`/v1/organizations/${orgId}/members?limit=100`, MemberPage, signal),
  });
  const channels = useQueries({
    queries: applications.map((app) => ({
      queryKey: ['channels', app.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/applications/${app.id}/channels?limit=100`, ChannelPage, signal),
    })),
  });
  const keys = useQueries({
    queries: applications.map((app) => ({
      queryKey: ['api-keys', app.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/applications/${app.id}/api-keys?limit=100`, ApiKeyPage, signal),
    })),
  });
  const incoming = useQueries({
    queries: applications.map((app) => ({
      queryKey: ['incoming-webhooks', app.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/applications/${app.id}/incoming-webhooks`, IncomingList, signal),
    })),
  });
  const memberById = new Map(
    members.data?.items.map((member) => [
      member.userId,
      { name: member.displayName || member.email, email: member.email },
    ]) ?? [],
  );
  const channelById = new Map(
    channels.flatMap((query) =>
      (query.data?.items ?? []).map((channel) => [channel.id, channel] as const),
    ),
  );
  const keyById = new Map(
    keys.flatMap((query) => (query.data?.items ?? []).map((key) => [key.id, key.name] as const)),
  );
  const incomingById = new Map(
    incoming.flatMap((query) => (query.data ?? []).map((hook) => [hook.id, hook.name] as const)),
  );
  const appById = new Map(applications.map((app) => [app.id, app.name]));
  const names: AuditNames = {
    currentUserId,
    member: (id) => memberById.get(id),
    channel: (id) => channelById.get(id),
    application: (id) => appById.get(id),
    apiKey: (id) => keyById.get(id),
    incomingWebhook: (id) => incomingById.get(id),
  };

  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (actorType) params.set('actorType', actorType);
  if (area) params.set('resourceType', area);
  if (action) params.set('action', action);
  if (actor) params.set('actorId', actor.id);
  if (resource) params.set('resourceId', resource.id);
  const filtered = params.size > 1;
  const query = params.toString();
  const entries = useInfiniteQuery({
    queryKey: ['audit', orgId, query],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      api.get(
        `/v1/organizations/${orgId}/audit?${query}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
        AuditPageSchema,
        signal,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
  const clear = () => {
    setActorType('');
    setArea('');
    setAction('');
    setActor(null);
    setResource(null);
  };
  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const actionGroups = AREAS.filter((item) => !area || item.resourceType === area);

  return (
    <>
      <PageHeader breadcrumb={orgName} title="Audit log" />
      <PageBody gap={20}>
        <Typography sx={{ fontSize: 12, lineHeight: 1.5, color: tokens.textSecondary }}>
          {resource
            ? `Every change to this ${AREA_LABEL.get(resource.type)?.toLowerCase() ?? resource.type}, newest first. Open a row for its before and after.`
            : `Every change to ${orgName} and its applications, newest first: who did it, through what, and what changed. Entries cannot be edited or deleted.`}
        </Typography>
        <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
          <FilterSelect label="Who" value={actorType} onChange={setActorType} width={170}>
            <MenuItem value="">Anyone</MenuItem>
            {ACTOR_TYPES.map((item) => (
              <MenuItem key={item.value} value={item.value}>
                {item.label}
              </MenuItem>
            ))}
          </FilterSelect>
          <FilterSelect
            label="Area"
            value={area}
            onChange={(value) => {
              setArea(value);
              if (value && action && !ACTIONS[value]?.some((item) => item.action === action)) {
                setAction('');
              }
            }}
            width={190}
          >
            <MenuItem value="">All areas</MenuItem>
            {AREAS.map((item) => (
              <MenuItem key={item.resourceType} value={item.resourceType}>
                {item.label}
              </MenuItem>
            ))}
          </FilterSelect>
          <FilterSelect label="Action" value={action} onChange={setAction} width={260}>
            <MenuItem value="">All actions</MenuItem>
            {actionGroups.flatMap((group) => [
              <ListSubheader
                key={`head-${group.resourceType}`}
                sx={{
                  fontSize: 10,
                  fontWeight: 600,
                  lineHeight: '24px',
                  color: tokens.textTertiary,
                  textTransform: 'uppercase',
                }}
              >
                {group.label}
              </ListSubheader>,
              ...(ACTIONS[group.resourceType] ?? []).map((item) => (
                <MenuItem
                  key={item.action}
                  value={item.action}
                  sx={{ justifyContent: 'space-between', gap: 2 }}
                >
                  {item.label}
                  <Mono size={10} color={tokens.textTertiary}>
                    {item.action}
                  </Mono>
                </MenuItem>
              )),
            ])}
          </FilterSelect>
          <Box sx={{ flexGrow: 1 }} />
          <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
            Newest first · {PAGE_SIZE} at a time
          </Typography>
        </Stack>
        {(actor || resource || filtered) && (
          <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
            {actor && (
              <Chip label={`Everything by ${actor.name}`} onRemove={() => setActor(null)} />
            )}
            {resource && (
              <Chip
                label={`History of ${AREA_LABEL.get(resource.type)?.toLowerCase().replace(/s$/, '') ?? resource.type}`}
                id={short(resource.id)}
                onRemove={() => setResource(null)}
              />
            )}
            <Link component="button" type="button" onClick={clear} sx={{ fontSize: 12 }}>
              Clear filters
            </Link>
          </Stack>
        )}

        <QueryState query={entries}>
          {(data) => {
            const items = data.pages.flatMap((page) => page.items);
            if (items.length === 0) {
              return (
                <Panel sx={{ px: 2.5, py: 2.5 }}>
                  <Stack spacing={1} sx={{ alignItems: 'flex-start' }}>
                    <Typography sx={{ color: tokens.textSecondary }}>
                      No entries match these filters.
                    </Typography>
                    <Link component="button" type="button" onClick={clear} sx={{ fontSize: 12 }}>
                      Clear filters
                    </Link>
                  </Stack>
                </Panel>
              );
            }
            return (
              <Stack spacing={2}>
                <Panel>
                  <Table sx={settingsTableSx}>
                    <TableHead>
                      <TableRow>
                        <TableCell sx={{ width: 150 }}>When</TableCell>
                        <TableCell sx={{ width: 240 }}>Who</TableCell>
                        <TableCell>What happened</TableCell>
                        <TableCell sx={{ width: 140 }}>Application</TableCell>
                        <TableCell sx={{ width: 44 }} />
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {items.map((entry) => (
                        <EntryRows
                          key={entry.id}
                          entry={entry}
                          names={names}
                          expanded={open.has(entry.id)}
                          onToggle={() => toggle(entry.id)}
                          onActor={(id, name) => setActor({ id, name })}
                          onResource={(id, type) => setResource({ id, type })}
                          onCopied={() => toast('Entry copied as JSON')}
                        />
                      ))}
                    </TableBody>
                  </Table>
                </Panel>
                <Stack
                  direction="row"
                  sx={{ alignItems: 'center', justifyContent: 'space-between' }}
                >
                  <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                    {entries.hasNextPage
                      ? `Showing ${items.length} entries`
                      : `All ${items.length} ${items.length === 1 ? 'entry' : 'entries'} shown`}
                  </Typography>
                  {entries.hasNextPage && (
                    <Button
                      variant="outlined"
                      disabled={entries.isFetchingNextPage}
                      onClick={() => void entries.fetchNextPage()}
                    >
                      Load {PAGE_SIZE} more
                    </Button>
                  )}
                </Stack>
              </Stack>
            );
          }}
        </QueryState>
      </PageBody>
    </>
  );
}

function EntryRows({
  entry,
  names,
  expanded,
  onToggle,
  onActor,
  onResource,
  onCopied,
}: {
  entry: AuditEntry;
  names: AuditNames;
  expanded: boolean;
  onToggle: () => void;
  onActor: (id: string, name: string) => void;
  onResource: (id: string, type: string) => void;
  onCopied: () => void;
}) {
  const who = actorOf(entry, names);
  const what = describe(entry, names);
  const app = applicationOf(entry, names);
  const fields = expanded ? detailFields(entry, names) : [];
  const area =
    AREA_LABEL.get(entry.resourceType)?.toLowerCase().replace(/s$/, '') ?? entry.resourceType;
  const line = { borderBottom: expanded ? 0 : undefined };
  return (
    <Fragment>
      <TableRow
        hover
        onClick={onToggle}
        sx={{ height: 58, cursor: 'pointer', bgcolor: expanded ? tokens.surfaceHeader : undefined }}
      >
        <TableCell sx={line}>
          <Stack spacing={0.25}>
            <Typography sx={{ fontSize: 12 }}>{timeAgo(entry.createdAt)}</Typography>
            <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
              {dayMonthTime(entry.createdAt)}
            </Typography>
          </Stack>
        </TableCell>
        <TableCell sx={line}>
          <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center', minWidth: 0 }}>
            <Avatar kind={who.kind} name={who.name} />
            <Stack spacing={0.25} sx={{ minWidth: 0 }}>
              <Typography sx={{ fontSize: 12, fontWeight: 600 }} noWrap>
                {who.name}
              </Typography>
              <Typography sx={{ fontSize: 11, color: tokens.textTertiary }} noWrap>
                {who.sub}
              </Typography>
            </Stack>
          </Stack>
        </TableCell>
        <TableCell sx={line}>
          <Stack spacing={0.375}>
            <Typography sx={{ fontSize: 12 }}>{what.sentence}</Typography>
            {what.known && (
              <Mono size={10} color={tokens.textTertiary}>
                {entry.action}
              </Mono>
            )}
          </Stack>
        </TableCell>
        <TableCell
          sx={{ ...line, fontSize: 12, color: app ? tokens.textSecondary : tokens.textTertiary }}
        >
          {app ?? '—'}
        </TableCell>
        <TableCell sx={line} align="right">
          <Box
            component="button"
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? 'Hide details' : 'Show details'}
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
            sx={{
              display: 'flex',
              border: 0,
              bgcolor: 'transparent',
              color: tokens.textTertiary,
              cursor: 'pointer',
              ml: 'auto',
            }}
          >
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </Box>
        </TableCell>
      </TableRow>
      {expanded && (
        <TableRow sx={{ bgcolor: tokens.surfaceHeader }}>
          <TableCell colSpan={5} sx={{ pt: 0.5, pb: 2.25, pl: { xs: '20px', lg: '410px' } }}>
            <Stack spacing={1.5}>
              <Stack spacing={0.75}>
                {[
                  ...fields,
                  ...(entry.requestId
                    ? [{ label: 'Request ID', value: entry.requestId, mono: true }]
                    : []),
                  ...(entry.actorId
                    ? [{ label: 'Actor ID', value: entry.actorId, mono: true }]
                    : []),
                  {
                    label: 'Resource',
                    value: `${entry.resourceType}${entry.resourceId ? ` ${entry.resourceId}` : ''}`,
                    mono: true,
                  },
                ].map((field) => (
                  <Stack key={field.label} direction="row" spacing={1.5}>
                    <Typography
                      sx={{ fontSize: 11, color: tokens.textTertiary, width: 110, flexShrink: 0 }}
                    >
                      {field.label}
                    </Typography>
                    {field.mono ? (
                      <Mono size={11} color={tokens.textSecondary}>
                        {field.value}
                      </Mono>
                    ) : (
                      <Typography sx={{ fontSize: 12, wordBreak: 'break-word' }}>
                        {field.value}
                      </Typography>
                    )}
                  </Stack>
                ))}
              </Stack>
              {!what.known && (
                <CodeBlock lines={JSON.stringify(entry.details, null, 2).split('\n')} />
              )}
              <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
                {entry.actorId && (
                  <Link
                    component="button"
                    type="button"
                    sx={{ fontSize: 12 }}
                    onClick={() => entry.actorId && onActor(entry.actorId, who.name)}
                  >
                    Everything by {who.name}
                  </Link>
                )}
                {entry.resourceId && (
                  <Link
                    component="button"
                    type="button"
                    sx={{ fontSize: 12 }}
                    onClick={() =>
                      entry.resourceId && onResource(entry.resourceId, entry.resourceType)
                    }
                  >
                    History of this {area}
                  </Link>
                )}
                <Link
                  component="button"
                  type="button"
                  sx={{ fontSize: 12 }}
                  onClick={() =>
                    void navigator.clipboard
                      ?.writeText(JSON.stringify(entry, null, 2))
                      .then(onCopied)
                  }
                >
                  Copy as JSON
                </Link>
              </Stack>
            </Stack>
          </TableCell>
        </TableRow>
      )}
    </Fragment>
  );
}

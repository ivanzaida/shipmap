import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  Skeleton,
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
  ApplicationSchema,
  ChannelSchema,
  CreateApplicationRequestSchema,
  SlugSchema,
  pageSchema,
  type Application,
} from '@shipmap/contracts';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { GitBranch, Plus } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { ApiRequestError, api } from '../api/client';
import { MutationError, useApiMutation } from '../components/mutation';
import {
  CopyButton,
  Field,
  Mono,
  Note,
  PageBody,
  PageHeader,
  Panel,
  StatusBadge,
  formatDay,
  initials,
} from '../components/ui';
import { tokens } from '../theme';

const ChannelPage = pageSchema(ChannelSchema);

/** Suggests a slug from a display name: "App C" → "app-c". */
export const suggestSlug = (name: string): string =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/g, '');

function DefaultChannel({ app }: { app: Application }) {
  const channels = useQuery({
    queryKey: ['channels', app.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/channels?limit=100`, ChannelPage, signal),
  });
  const slug = channels.data?.items.find((channel) => channel.id === app.defaultChannelId)?.slug;
  return <Mono color={tokens.textSecondary}>{slug ?? (app.defaultChannelId ? '…' : 'none')}</Mono>;
}

export function ApplicationsPage({
  organizationName,
  applications,
  appId,
  canCreate,
  onOpen,
  onNew,
  emptyOrganizationActions,
}: {
  organizationName: string;
  applications: UseQueryResult<{ items: Application[] }>;
  appId: string | null;
  canCreate: boolean;
  onOpen: (id: string) => void;
  onNew: () => void;
  /** Shown once the organization has no applications, e.g. deleting it. */
  emptyOrganizationActions?: ReactNode;
}) {
  const items = applications.data?.items ?? [];
  return (
    <>
      <PageHeader
        breadcrumb={organizationName}
        title="Applications"
        actions={
          canCreate && (
            <Button variant="contained" startIcon={<Plus />} onClick={onNew}>
              New application
            </Button>
          )
        }
      />
      <PageBody gap={16}>
        <Typography sx={{ maxWidth: 720, color: tokens.textSecondary, lineHeight: 1.5 }}>
          Each application has its own releases, channels, rollouts, CI keys, signing keys and
          installations. Desktop builds embed the application ID to find their updates.
        </Typography>
        {applications.isError ? (
          <Panel padded>
            <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
              <Typography sx={{ flexGrow: 1, color: tokens.danger }}>
                Could not load applications.
              </Typography>
              <Button variant="outlined" onClick={() => void applications.refetch()}>
                Retry
              </Button>
            </Stack>
          </Panel>
        ) : !applications.isPending && items.length === 0 ? (
          <Panel padded>
            <Stack spacing={1} sx={{ alignItems: 'flex-start' }}>
              <Typography sx={{ fontSize: 15, fontWeight: 600 }}>No applications yet</Typography>
              <Typography sx={{ color: tokens.textSecondary }}>
                {canCreate
                  ? 'Create one per desktop product you ship.'
                  : `An owner or admin of ${organizationName} can create the first one.`}
              </Typography>
              {canCreate && (
                <Button variant="contained" startIcon={<Plus />} onClick={onNew} sx={{ mt: 1 }}>
                  New application
                </Button>
              )}
            </Stack>
          </Panel>
        ) : (
          <Panel>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell>Application</TableCell>
                  <TableCell sx={{ width: 330 }}>Application ID</TableCell>
                  <TableCell sx={{ width: 150 }}>Default channel</TableCell>
                  <TableCell sx={{ width: 160 }}>New installations</TableCell>
                  <TableCell sx={{ width: 120 }}>Created</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {applications.isPending
                  ? [0, 1, 2].map((row) => (
                      <TableRow key={row}>
                        <TableCell colSpan={5} sx={{ height: 64 }}>
                          <Skeleton width="60%" />
                        </TableCell>
                      </TableRow>
                    ))
                  : items.map((app) => {
                      const current = app.id === appId;
                      return (
                        <TableRow
                          key={app.id}
                          hover
                          onClick={() => onOpen(app.id)}
                          sx={{ cursor: 'pointer', height: 64, '& td': { whiteSpace: 'nowrap' } }}
                        >
                          <TableCell>
                            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                              <Box
                                sx={{
                                  width: 32,
                                  height: 32,
                                  flexShrink: 0,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: 12,
                                  fontWeight: 600,
                                  bgcolor: current ? tokens.ink : tokens.surfaceSunken,
                                  color: current ? '#FFFFFF' : tokens.textSecondary,
                                }}
                              >
                                {initials(app.name)}
                              </Box>
                              <Stack spacing={0.25}>
                                <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                                  <Typography sx={{ fontWeight: 600 }}>{app.name}</Typography>
                                  {current && <StatusBadge tone="accent" label="current" />}
                                </Stack>
                                <Mono size={11} color={tokens.textTertiary}>
                                  {app.slug}
                                </Mono>
                              </Stack>
                            </Stack>
                          </TableCell>
                          <TableCell>
                            <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                              <Mono color={tokens.textSecondary}>{app.id}</Mono>
                              <CopyButton value={app.id} label="Copy application ID" />
                            </Stack>
                          </TableCell>
                          <TableCell>
                            <DefaultChannel app={app} />
                          </TableCell>
                          <TableCell>
                            {app.registrationEnabled ? (
                              <StatusBadge tone="success" label="accepting" />
                            ) : (
                              <StatusBadge tone="neutral" label="closed" />
                            )}
                          </TableCell>
                          <TableCell>
                            <Mono color={tokens.textSecondary}>{formatDay(app.createdAt)}</Mono>
                          </TableCell>
                        </TableRow>
                      );
                    })}
              </TableBody>
            </Table>
          </Panel>
        )}
        <Typography
          sx={{ maxWidth: 720, fontSize: 12, color: tokens.textTertiary, lineHeight: 1.5 }}
        >
          Delete an application in its Settings · General. A slug is fixed once created; the name
          can change in the application's Settings.
        </Typography>
        {applications.isSuccess && items.length === 0 && emptyOrganizationActions}
      </PageBody>
    </>
  );
}

export function NewApplicationDialog({
  open,
  orgId,
  organizationSlug,
  onClose,
  onCreated,
}: {
  open: boolean;
  orgId: string;
  organizationSlug: string;
  onClose: () => void;
  onCreated: (app: Application) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [accepting, setAccepting] = useState(true);
  const effectiveSlug = slugEdited ? slug : suggestSlug(name);
  const slugCheck = SlugSchema.safeParse(effectiveSlug);
  const parsed = CreateApplicationRequestSchema.safeParse({
    name,
    slug: effectiveSlug,
    registrationEnabled: accepting,
  });
  const reset = () => {
    setName('');
    setSlug('');
    setSlugEdited(false);
    setAccepting(true);
  };
  const create = useApiMutation(
    () => {
      if (!parsed.success) {
        throw new Error('Check the name and slug.');
      }
      return api.post(`/v1/organizations/${orgId}/applications`, parsed.data, ApplicationSchema);
    },
    [['applications', orgId]],
    (app) => {
      void queryClient.invalidateQueries({ queryKey: ['applications', orgId] });
      reset();
      onCreated(app);
    },
  );
  const slugTaken = create.error instanceof ApiRequestError && create.error.code === 'slug_taken';
  const slugError =
    effectiveSlug !== '' && !slugCheck.success
      ? 'Use lowercase letters, digits or hyphens.'
      : slugTaken
        ? `Application slug ${effectiveSlug} is already in use.`
        : null;
  const close = () => {
    reset();
    create.reset();
    onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      maxWidth={false}
      slotProps={{ paper: { sx: { width: 520 } } }}
    >
      <Stack spacing={0.75} sx={{ px: 3.5, pt: 3, pb: 1 }}>
        <Typography sx={{ fontSize: 18, fontWeight: 600 }}>New application</Typography>
        <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
          A separate product with its own releases, channels, keys and installations.
        </Typography>
      </Stack>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Field
            label="Name"
            value={name}
            placeholder="App C"
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <Field
            label="Slug"
            value={effectiveSlug}
            error={slugError}
            help="Lowercase letters, digits and hyphens, 2–63 characters. Suggested from the name; it cannot change later."
            onChange={(event) => {
              setSlugEdited(true);
              setSlug(event.target.value);
              create.reset();
            }}
            slotProps={{
              input: {
                startAdornment: (
                  <Box component="span" sx={{ mr: 0.75, whiteSpace: 'nowrap' }}>
                    <Mono color={tokens.textTertiary}>{`${organizationSlug} /`}</Mono>
                  </Box>
                ),
              },
              htmlInput: { style: { fontFamily: tokens.fontData } },
            }}
          />
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'flex-start' }}>
            <Switch
              size="small"
              checked={accepting}
              onChange={(event) => setAccepting(event.target.checked)}
              slotProps={{ input: { 'aria-label': 'Accept new installations' } }}
            />
            <Stack spacing={0.25}>
              <Typography sx={{ fontWeight: 500 }}>Accept new installations</Typography>
              <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
                Desktop builds can register with this application's ID. Turn off to freeze the
                fleet.
              </Typography>
            </Stack>
          </Stack>
          <Note icon={<GitBranch size={14} />}>
            Also creates a public stable channel as the default.
          </Note>
          {!slugTaken && <MutationError error={create.error} />}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={close}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={!parsed.success || create.isPending}
          onClick={() => create.mutate(undefined)}
        >
          Create application
        </Button>
      </DialogActions>
    </Dialog>
  );
}

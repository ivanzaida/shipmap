import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import {
  ApplicationDeletionSchema,
  ApplicationSchema,
  MemberSchema,
  OrganizationDeletionSchema,
  pageSchema,
  type ApplicationDeletion,
  type OrganizationDeletion,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import {
  KeyRound,
  LayoutGrid,
  MonitorOff,
  Package,
  ScrollText,
  Trash2,
  TriangleAlert,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api } from '../../api/client';
import { MutationError, useApiMutation } from '../../components/mutation';
import { Mono, Panel } from '../../components/ui';
import { tokens } from '../../theme';
import { DialogHeader, SettingsSection } from './parts';

const ApplicationPage = pageSchema(ApplicationSchema);
const MemberPage = pageSchema(MemberSchema);

/** "3.4 GB", "120 MB", "512 KB". */
export const formatBytes = (bytes: number): string => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
};

export type Consequence = { icon: LucideIcon; text: ReactNode; danger?: boolean };

/**
 * A permanent deletion (ADR 0019): what goes and what stays, and the slug
 * typed to confirm. The slug is sent with the request and checked again by
 * the server.
 */
export function DeleteDialog({
  title,
  summary,
  consequences,
  slug,
  confirmLabel,
  refusal,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  title: string;
  summary: string;
  consequences: Consequence[];
  slug: string;
  confirmLabel: string;
  /** Why it cannot be deleted right now; keeps the button off. */
  refusal?: ReactNode;
  busy: boolean;
  error: Error | null;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  return (
    <Dialog
      open
      onClose={busy ? undefined : onClose}
      maxWidth={false}
      slotProps={{ paper: { sx: { width: 580 } } }}
    >
      <DialogHeader title={title} summary={summary} />
      <DialogContent>
        <Stack spacing={1.25} sx={{ pt: 1 }}>
          {refusal ? (
            <Stack
              direction="row"
              spacing={1.25}
              sx={{ alignItems: 'flex-start', px: 1.5, py: 1.25, bgcolor: tokens.warningSoft }}
            >
              <TriangleAlert
                size={14}
                color={tokens.warning}
                style={{ flexShrink: 0, marginTop: 2 }}
              />
              <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.ink }}>
                {refusal}
              </Typography>
            </Stack>
          ) : (
            consequences.map(({ icon: Icon, text, danger }, index) => (
              <Stack key={index} direction="row" spacing={1.25} sx={{ alignItems: 'flex-start' }}>
                <Icon
                  size={14}
                  color={danger ? tokens.danger : tokens.textSecondary}
                  style={{ flexShrink: 0, marginTop: 2 }}
                />
                <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.ink }}>
                  {text}
                </Typography>
              </Stack>
            ))
          )}
          {!refusal && (
            <Stack spacing={0.75} sx={{ pt: 1 }}>
              <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
                <Typography
                  component="label"
                  htmlFor="delete-confirm"
                  sx={{ fontSize: 12, fontWeight: 500 }}
                >
                  Type
                </Typography>
                <Box sx={{ px: 0.625, bgcolor: tokens.surfaceSunken }}>
                  <Mono size={12}>{slug}</Mono>
                </Box>
                <Typography sx={{ fontSize: 12, fontWeight: 500 }}>to confirm</Typography>
              </Stack>
              <TextField
                id="delete-confirm"
                size="small"
                hiddenLabel
                fullWidth
                autoFocus
                value={typed}
                disabled={busy}
                onChange={(event) => setTyped(event.target.value)}
                slotProps={{
                  htmlInput: {
                    spellCheck: false,
                    autoComplete: 'off',
                    style: { fontFamily: tokens.fontData },
                  },
                }}
              />
            </Stack>
          )}
          <MutationError error={error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          color="error"
          disabled={Boolean(refusal) || typed !== slug || busy}
          onClick={onConfirm}
        >
          {busy ? 'Deleting…' : confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** What a deleted application's storage cleanup did, for the toast. */
export function applicationDeletedMessage(name: string, result: ApplicationDeletion) {
  const { storage } = result;
  if (!storage.complete) {
    return {
      message: `${name} was deleted. ${storage.objectsFailed} stored ${storage.objectsFailed === 1 ? 'file' : 'files'} couldn't be removed now; the storage cleanup removes them later.`,
      tone: 'warning' as const,
    };
  }
  return {
    message:
      storage.objectsDeleted === 0
        ? `${name} was deleted.`
        : `${name} was deleted, with ${storage.objectsDeleted} stored ${storage.objectsDeleted === 1 ? 'file' : 'files'} (${formatBytes(storage.bytesDeleted)}).`,
    tone: 'success' as const,
  };
}

function DangerRow({
  title,
  who,
  description,
  button,
  last = false,
  onClick,
}: {
  title: string;
  who: string;
  description: string;
  button: string;
  last?: boolean;
  onClick: () => void;
}) {
  return (
    <Stack
      direction="row"
      spacing={3}
      sx={{
        alignItems: 'center',
        px: 3,
        py: '18px',
        borderBottom: last ? 0 : `1px solid ${tokens.border}`,
      }}
    >
      <Stack spacing={0.5} sx={{ flexGrow: 1, minWidth: 0 }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'baseline' }}>
          <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{title}</Typography>
          <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>{who}</Typography>
        </Stack>
        <Typography sx={{ fontSize: 12, lineHeight: 1.45, color: tokens.textSecondary }}>
          {description}
        </Typography>
      </Stack>
      <Button
        variant="outlined"
        color="error"
        startIcon={<Trash2 />}
        onClick={onClick}
        sx={{ flexShrink: 0 }}
      >
        {button}
      </Button>
    </Stack>
  );
}

/**
 * Settings · General · Danger zone: delete the application (owners and
 * admins) or the organization (owners).
 */
export function DangerZone({
  orgId,
  orgName,
  orgSlug,
  app,
  canDeleteApplication,
  canDeleteOrganization,
  onApplicationDeleted,
  onOrganizationDeleted,
}: {
  orgId: string;
  orgName: string;
  orgSlug: string;
  /** Null on the Applications page of an organization without applications. */
  app: { id: string; name: string; slug: string } | null;
  canDeleteApplication: boolean;
  canDeleteOrganization: boolean;
  onApplicationDeleted?: (result: ApplicationDeletion) => void;
  onOrganizationDeleted: (result: OrganizationDeletion) => void;
}) {
  const [deleting, setDeleting] = useState<'application' | 'organization' | null>(null);
  const applications = useQuery({
    queryKey: ['applications', orgId],
    enabled: deleting === 'organization',
    queryFn: ({ signal }) =>
      api.get(`/v1/organizations/${orgId}/applications?limit=100`, ApplicationPage, signal),
  });
  const members = useQuery({
    queryKey: ['members', orgId],
    enabled: deleting === 'organization',
    retry: false,
    queryFn: ({ signal }) =>
      api.get(`/v1/organizations/${orgId}/members?limit=100`, MemberPage, signal),
  });
  const deleteApplication = useApiMutation(
    () =>
      api.delete(
        `/v1/applications/${app?.id ?? ''}?confirm=${encodeURIComponent(app?.slug ?? '')}`,
        ApplicationDeletionSchema,
      ),
    [['applications', orgId]],
    (result) => {
      setDeleting(null);
      onApplicationDeleted?.(result);
    },
  );
  const deleteOrganization = useApiMutation(
    () =>
      api.delete(
        `/v1/organizations/${orgId}?confirm=${encodeURIComponent(orgSlug)}`,
        OrganizationDeletionSchema,
      ),
    [['me']],
    (result) => {
      setDeleting(null);
      onOrganizationDeleted(result);
    },
  );
  const showApplication = canDeleteApplication && app !== null;
  if (!showApplication && !canDeleteOrganization) {
    return null;
  }
  const appNames = applications.data?.items.map((item) => item.name) ?? [];
  const memberCount = members.data?.items.length;

  return (
    <SettingsSection
      title="Danger zone"
      tone="danger"
      help="Deleting is immediate and permanent. Shipmap keeps no copy to restore from; only your instance's backups can bring it back."
    >
      <Panel sx={{ border: `1px solid ${tokens.danger}` }}>
        {showApplication && (
          <DangerRow
            title={`Delete ${app.name}`}
            who="owners and admins"
            description="Removes its releases and stored artifacts, channels, rollouts, installations, signing and API keys, webhooks and update data. Installations stop getting updates at their next check. The organization's audit log keeps its history."
            button="Delete application…"
            last={!canDeleteOrganization}
            onClick={() => setDeleting('application')}
          />
        )}
        {canDeleteOrganization && (
          <DangerRow
            title={`Delete ${orgName}`}
            who="owners only"
            description="Deletes every application in it as above, then all memberships. People keep their Shipmap accounts and can join or create another organization."
            button="Delete organization…"
            last
            onClick={() => setDeleting('organization')}
          />
        )}
      </Panel>
      {deleting === 'application' && app && (
        <DeleteDialog
          title={`Delete ${app.name} permanently?`}
          summary="Everything below is removed now, in one step. Only restoring your instance's backup brings it back."
          slug={app.slug}
          confirmLabel={`Delete ${app.name}`}
          consequences={[
            {
              icon: Package,
              danger: true,
              text: 'Releases and their artifacts, including the files in storage. A running rollout ends without webhook events.',
            },
            {
              icon: MonitorOff,
              danger: true,
              text: 'Installations and their credentials: they stop getting updates at their next check. Ship a final release that tells users where to go first, if they need one.',
            },
            {
              icon: KeyRound,
              danger: true,
              text: 'Signing keys, CI API keys, webhooks, incoming webhooks, enrollment tokens, update reports and notification choices for this application.',
            },
            {
              icon: ScrollText,
              text: `Kept: the audit log of ${orgName}, with every entry about ${app.name} and a final application.deleted entry.`,
            },
          ]}
          busy={deleteApplication.isPending}
          error={deleteApplication.error}
          onConfirm={() => deleteApplication.mutate(undefined)}
          onClose={() => {
            deleteApplication.reset();
            setDeleting(null);
          }}
        />
      )}
      {deleting === 'organization' && (
        <DeleteDialog
          title={`Delete ${orgName} permanently?`}
          summary="Every application in it is deleted as when you delete one, then every membership. Only restoring your instance's backup brings it back."
          slug={orgSlug}
          confirmLabel={`Delete ${orgName}`}
          consequences={[
            {
              icon: LayoutGrid,
              danger: true,
              text:
                appNames.length === 0
                  ? 'It has no applications.'
                  : `${appNames.length} ${appNames.length === 1 ? 'application' : 'applications'}: ${appNames.join(', ')}. Their installations stop getting updates.`,
            },
            {
              icon: Users,
              danger: true,
              text: `${memberCount === undefined ? 'Its members lose' : `${memberCount} ${memberCount === 1 ? 'member loses' : 'members lose'}`} access to it. Their Shipmap accounts stay; they can join or create another organization.`,
            },
            {
              icon: ScrollText,
              text: 'Its audit log is kept in the database but nobody can open it in the dashboard any more; your instance operator can.',
            },
          ]}
          busy={deleteOrganization.isPending}
          error={deleteOrganization.error}
          onConfirm={() => deleteOrganization.mutate(undefined)}
          onClose={() => {
            deleteOrganization.reset();
            setDeleting(null);
          }}
        />
      )}
    </SettingsSection>
  );
}

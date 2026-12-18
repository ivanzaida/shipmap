import { Button, MenuItem, Stack, Switch, TextField, Typography } from '@mui/material';
import {
  ApplicationSchema,
  ChannelSchema,
  OrganizationSchema,
  pageSchema,
  type Application,
  type FreshnessMode,
  type UpdateApplicationRequest,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api/client';
import { ConfirmDialog, useApiMutation, useOptimisticMutation } from '../../components/mutation';
import { QueryState } from '../../components/status';
import { useToast } from '../../components/toast';
import { CopyButton, Mono, Panel } from '../../components/ui';
import { tokens } from '../../theme';
import { SettingRow, SettingsSection } from './parts';

const ChannelPage = pageSchema(ChannelSchema);

type Toggle = Pick<UpdateApplicationRequest, 'registrationEnabled' | 'updateReportingEnabled'>;
type FailedField = keyof Toggle | 'name' | 'channel';

function SwitchControl({
  checked,
  disabled,
  name,
  state,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  /** Accessible name of the switch. */
  name: string;
  /** Visible state next to it, e.g. Accepting / Closed. */
  state: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <>
      <Switch
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        slotProps={{ input: { 'aria-label': name } }}
      />
      <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>{state}</Typography>
    </>
  );
}

/** Name input with a Rename button, or plain text for read-only roles. */
function RenameControl({
  current,
  canManage,
  busy,
  onRename,
  label,
}: {
  current: string;
  canManage: boolean;
  busy: boolean;
  onRename: (name: string) => void;
  label: string;
}) {
  const [name, setName] = useState(current);
  if (!canManage) {
    return <Typography sx={{ fontSize: 13 }}>{current}</Typography>;
  }
  const trimmed = name.trim();
  const ready = trimmed !== '' && trimmed !== current && !busy;
  return (
    <>
      <TextField
        size="small"
        hiddenLabel
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && ready) onRename(trimmed);
        }}
        sx={{ width: 360, maxWidth: '100%' }}
        slotProps={{ htmlInput: { 'aria-label': label, maxLength: 200 } }}
      />
      <Button variant="outlined" disabled={!ready} onClick={() => onRename(trimmed)}>
        Rename
      </Button>
    </>
  );
}

function ApplicationPanel({
  application,
  orgSlug,
  canManage,
}: {
  application: Application;
  orgSlug: string;
  canManage: boolean;
}) {
  const toast = useToast();
  const [failed, setFailed] = useState<{ field: FailedField; message: string } | null>(null);
  const [confirmReportsOff, setConfirmReportsOff] = useState(false);
  const channels = useQuery({
    queryKey: ['channels', application.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${application.id}/channels?limit=100`, ChannelPage, signal),
  });
  const update = useApiMutation(
    (body: { name: string } | { defaultChannelId: string }) =>
      api.patch(`/v1/applications/${application.id}`, body, ApplicationSchema),
    [['application', application.id], ['applications']],
  );
  const toggle = useOptimisticMutation({
    queryKey: ['application', application.id],
    mutationFn: (body: Toggle) =>
      api.patch(`/v1/applications/${application.id}`, body, ApplicationSchema),
    apply: (data: Application, body) => ({ ...data, ...body }),
    invalidate: [['applications']],
  });
  const switchTo = (body: Toggle) => {
    const field: FailedField =
      body.registrationEnabled === undefined ? 'updateReportingEnabled' : 'registrationEnabled';
    setFailed(null);
    toggle.mutate(body, {
      onError: (error) =>
        setFailed({ field, message: `Could not save: ${error.message}. The switch went back.` }),
    });
  };
  const errorFor = (field: FailedField) => (failed?.field === field ? failed.message : undefined);
  const defaultChannel = channels.data?.items.find(
    (channel) => channel.id === application.defaultChannelId,
  );

  return (
    <SettingsSection
      title="Application"
      help="The application's name, who can register, what it stores and where new installations land. The slug and ID never change."
    >
      <Panel>
        <SettingRow
          title="Name"
          help="Shown in the dashboard and the CLI. Renaming does not affect installations."
          error={errorFor('name')}
        >
          <RenameControl
            key={application.name}
            label="Application name"
            current={application.name}
            canManage={canManage}
            busy={update.isPending}
            onRename={(name) => {
              setFailed(null);
              update.mutate(
                { name },
                {
                  onSuccess: () => toast(`Renamed to ${name}`),
                  onError: (error) => setFailed({ field: 'name', message: error.message }),
                },
              );
            }}
          />
        </SettingRow>
        <SettingRow title="Slug" help="Fixed once created.">
          <Typography sx={{ fontSize: 13, color: tokens.textSecondary }}>
            {orgSlug} / {application.slug}
          </Typography>
        </SettingRow>
        <SettingRow
          title="Application ID"
          help="Embed it in the desktop build's SDK configuration. It is public: it only lets installations register and ask for updates."
        >
          <Stack
            direction="row"
            spacing={1}
            sx={{
              alignItems: 'center',
              bgcolor: tokens.surfaceSunken,
              pl: 1.5,
              pr: 0.75,
              py: '4px',
              minWidth: 0,
            }}
          >
            <Mono size={12}>{application.id}</Mono>
            <CopyButton value={application.id} label="Copy application ID" />
          </Stack>
        </SettingRow>
        <SettingRow
          title="Accept new installations"
          help="Desktop builds can register with this application's ID. Turn off to freeze the fleet: new registrations get 403, existing installations keep updating."
          error={errorFor('registrationEnabled')}
        >
          <SwitchControl
            checked={application.registrationEnabled}
            disabled={!canManage}
            name="Accept new installations"
            state={application.registrationEnabled ? 'Accepting' : 'Closed'}
            onChange={(registrationEnabled) => switchTo({ registrationEnabled })}
          />
        </SettingRow>
        <SettingRow
          title="Update reports"
          help="Store update-attempt reports for update health and the rollout health gates. Off: nothing new is stored, health stops moving and gated rollouts hold."
          error={errorFor('updateReportingEnabled')}
        >
          <SwitchControl
            checked={application.updateReportingEnabled}
            disabled={!canManage}
            name="Store update reports"
            state={application.updateReportingEnabled ? 'Stored' : 'Not stored'}
            onChange={(on) =>
              on ? switchTo({ updateReportingEnabled: true }) : setConfirmReportsOff(true)
            }
          />
          {!application.updateReportingEnabled && (
            <Typography sx={{ fontSize: 12, color: tokens.warning }}>
              Gated rollouts of {application.name} will hold until reports are on again.
            </Typography>
          )}
        </SettingRow>
        <SettingRow
          last
          title="Default channel"
          help="New installations that do not ask for a public channel join this one."
          error={errorFor('channel') ?? (channels.isError ? channels.error.message : undefined)}
        >
          {canManage && channels.data ? (
            <TextField
              select
              size="small"
              hiddenLabel
              value={application.defaultChannelId ?? ''}
              disabled={update.isPending}
              onChange={(event) => {
                setFailed(null);
                update.mutate(
                  { defaultChannelId: event.target.value },
                  { onError: (error) => setFailed({ field: 'channel', message: error.message }) },
                );
              }}
              sx={{ width: 360, maxWidth: '100%' }}
              slotProps={{ htmlInput: { 'aria-label': 'Default channel' } }}
            >
              {channels.data.items.map((channel) => (
                <MenuItem key={channel.id} value={channel.id}>
                  {channel.name} ({channel.slug})
                </MenuItem>
              ))}
            </TextField>
          ) : (
            <Typography sx={{ fontSize: 13 }}>
              {defaultChannel ? `${defaultChannel.name} (${defaultChannel.slug})` : '—'}
            </Typography>
          )}
        </SettingRow>
      </Panel>
      <ConfirmDialog
        open={confirmReportsOff}
        title="Stop storing update reports?"
        confirmLabel="Turn off"
        cancelLabel="Keep"
        onConfirm={() => {
          setConfirmReportsOff(false);
          switchTo({ updateReportingEnabled: false });
        }}
        onClose={() => setConfirmReportsOff(false)}
      >
        Nothing new is stored and update health stops moving. Staged rollouts of {application.name}{' '}
        with a health gate hold instead of advancing until reports are on again.
      </ConfirmDialog>
    </SettingsSection>
  );
}

const FRESHNESS_MODES: { value: FreshnessMode; label: string; help: string }[] = [
  {
    value: 'off',
    label: 'Off',
    help: 'Offers ignore signed heads. Heads are still accepted and served to clients, and refresh events go out only for channels that have one.',
  },
  {
    value: 'monitor',
    label: 'Monitor',
    help: 'Offers ignore signed heads; heads are served, and a refresh event goes out whenever a channel’s permitted releases change. Use it while builds verify heads without enforcing them.',
  },
  {
    value: 'enforce',
    label: 'Enforce',
    help: 'Only releases the channel’s current signed head lists are offered. Set it last, once builds that enforce freshness are out.',
  },
];

/**
 * The server's use of signed channel heads (ADR 0021). It only narrows what
 * the server offers; client builds pin their own FreshnessPolicy.
 */
function FreshnessPanel({
  application,
  canManage,
}: {
  application: Application;
  canManage: boolean;
}) {
  const toast = useToast();
  const [pending, setPending] = useState<FreshnessMode | null>(null);
  const update = useApiMutation(
    (freshnessMode: FreshnessMode) =>
      api.patch(`/v1/applications/${application.id}`, { freshnessMode }, ApplicationSchema),
    [['application', application.id], ['applications'], ['channel-head']],
    (result) => {
      setPending(null);
      toast(`Freshness mode is now ${result.freshnessMode}`);
    },
  );
  const current = FRESHNESS_MODES.find((mode) => mode.value === application.freshnessMode);
  const narrows = (mode: FreshnessMode) => mode === 'enforce';
  return (
    <SettingsSection
      title="Metadata freshness"
      help="Signed, expiring channel heads list the releases each channel may offer. Your CI signs them with a freshness key (shipmap head sign, then shipmap head refresh on a schedule)."
    >
      <Panel>
        <SettingRow
          last
          title="Server mode"
          help={
            <>
              Controls only what the server offers. Each desktop build pins its own policy
              (FreshnessPolicy Off, Monitor or Enforce) and never takes it from the server.{' '}
              {current?.help}
            </>
          }
          error={update.error?.message}
        >
          {canManage ? (
            <TextField
              select
              size="small"
              hiddenLabel
              value={application.freshnessMode}
              disabled={update.isPending}
              onChange={(event) => {
                const next = FRESHNESS_MODES.find((mode) => mode.value === event.target.value);
                if (!next || next.value === application.freshnessMode) return;
                if (narrows(next.value) && !narrows(application.freshnessMode)) {
                  setPending(next.value);
                } else {
                  update.mutate(next.value);
                }
              }}
              sx={{ width: 240, maxWidth: '100%' }}
              slotProps={{ htmlInput: { 'aria-label': 'Freshness mode' } }}
            >
              {FRESHNESS_MODES.map((mode) => (
                <MenuItem key={mode.value} value={mode.value}>
                  {mode.label}
                </MenuItem>
              ))}
            </TextField>
          ) : (
            <Typography sx={{ fontSize: 13 }}>
              {current?.label ?? application.freshnessMode}
            </Typography>
          )}
        </SettingRow>
      </Panel>
      <ConfirmDialog
        open={pending !== null}
        title={`Offer only releases in signed heads?`}
        confirmLabel={`Switch to ${pending ?? ''}`}
        busy={update.isPending}
        onConfirm={() => pending && update.mutate(pending)}
        onClose={() => setPending(null)}
      >
        From now on every channel of {application.name} offers only releases its current signed head
        lists. A channel without a head offers nothing, and a newly promoted release is offered only
        after a new head is signed. Check each channel&apos;s signed head first.
      </ConfirmDialog>
    </SettingsSection>
  );
}

export function ApplicationSettings({
  appId,
  orgSlug,
  canManage,
}: {
  appId: string;
  orgSlug: string;
  canManage: boolean;
}) {
  const application = useQuery({
    queryKey: ['application', appId],
    queryFn: ({ signal }) => api.get(`/v1/applications/${appId}`, ApplicationSchema, signal),
  });
  return (
    <QueryState query={application}>
      {(data) => (
        <Stack spacing={3.5}>
          <ApplicationPanel
            key={data.id}
            application={data}
            orgSlug={orgSlug}
            canManage={canManage}
          />
          <FreshnessPanel application={data} canManage={canManage} />
        </Stack>
      )}
    </QueryState>
  );
}

/** The organization's name; only owners change it (organization.manage). */
export function OrganizationSettings({
  orgId,
  name,
  slug,
  canManage,
}: {
  orgId: string;
  name: string;
  slug: string;
  canManage: boolean;
}) {
  const toast = useToast();
  const rename = useApiMutation(
    (next: string) => api.patch(`/v1/organizations/${orgId}`, { name: next }, OrganizationSchema),
    [['me']],
    (result) => toast(`Renamed to ${result.name}`),
  );
  return (
    <SettingsSection
      title="Organization"
      help={`${name} holds the members, roles and audit log shared by all of its applications. Owners only.`}
    >
      <Panel>
        <SettingRow
          title="Name"
          help="Shown in the sidebar and to every member."
          error={rename.error?.message}
        >
          <RenameControl
            key={name}
            label="Organization name"
            current={name}
            canManage={canManage}
            busy={rename.isPending}
            onRename={(next) => rename.mutate(next)}
          />
        </SettingRow>
        <SettingRow last title="Slug" help="Fixed once created.">
          <Typography sx={{ fontSize: 13, color: tokens.textSecondary }}>{slug}</Typography>
        </SettingRow>
      </Panel>
    </SettingsSection>
  );
}

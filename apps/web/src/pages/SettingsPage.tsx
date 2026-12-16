import { Divider, Stack, Typography } from '@mui/material';
import type { RoleName } from '@shipmap/contracts';
import type { ReactNode } from 'react';
import { can } from '../auth/permissions';
import { ApplicationSettings, NewApplication } from './settings/ApplicationSettings';
import { ChannelSettings } from './settings/ChannelSettings';
import { EventSettings } from './settings/EventSettings';
import { IncomingWebhookSettings } from './settings/IncomingWebhookSettings';
import { ApiKeySettings, SigningKeySettings } from './settings/KeySettings';
import { MemberSettings } from './settings/MemberSettings';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Stack spacing={1.5}>
      <Typography variant="subtitle1">{title}</Typography>
      {children}
      <Divider />
    </Stack>
  );
}

export function SettingsPage({
  orgId,
  appId,
  role,
  currentUserId,
  onApplicationCreated,
}: {
  orgId: string;
  appId: string | null;
  role: RoleName | null;
  currentUserId: string;
  onApplicationCreated: (id: string) => void;
}) {
  const manageApps = can(role, 'applications.manage');
  return (
    <Stack spacing={3}>
      <Typography variant="h6">Settings</Typography>
      {appId && (
        <>
          <Section title="Application">
            <ApplicationSettings appId={appId} canManage={manageApps} />
          </Section>
          <Section title="Channels">
            <ChannelSettings appId={appId} canManage={manageApps} />
          </Section>
          {can(role, 'credentials.manage') && (
            <Section title="CI API keys">
              <ApiKeySettings appId={appId} />
            </Section>
          )}
          <Section title="Signing keys">
            <SigningKeySettings appId={appId} canManage={manageApps} />
          </Section>
          {manageApps && (
            <>
              <Section title="Incoming webhooks">
                <IncomingWebhookSettings appId={appId} />
              </Section>
              <Section title="Events">
                <EventSettings appId={appId} />
              </Section>
            </>
          )}
        </>
      )}
      <Section title="Members">
        <MemberSettings
          orgId={orgId}
          canManage={can(role, 'members.manage')}
          currentUserId={currentUserId}
        />
      </Section>
      {manageApps && (
        <Section title="New application">
          <NewApplication orgId={orgId} onCreated={onApplicationCreated} />
        </Section>
      )}
    </Stack>
  );
}

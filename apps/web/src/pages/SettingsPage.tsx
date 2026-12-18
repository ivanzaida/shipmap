import { Box, Stack, Tab, Tabs, Typography, type TabsActions } from '@mui/material';
import type {
  Application,
  ApplicationDeletion,
  EnrollmentToken,
  OrganizationDeletion,
  RoleName,
  WebhookEndpoint,
} from '@shipmap/contracts';
import { Copy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { can } from '../auth/permissions';
import { PageBody, PageHeader, Panel } from '../components/ui';
import { tokens } from '../theme';
import { ApplicationSettings, OrganizationSettings } from './settings/ApplicationSettings';
import { ChannelSettings } from './settings/ChannelSettings';
import { DangerZone } from './settings/DangerZone';
import { EnrollmentTokenSettings } from './settings/EnrollmentTokenSettings';
import { DeliveriesView, EventSettings } from './settings/EventSettings';
import { IncomingWebhookSettings } from './settings/IncomingWebhookSettings';
import { ApiKeySettings, SigningKeySettings } from './settings/KeySettings';
import { MemberSettings } from './settings/MemberSettings';
import { NotificationSettings } from './settings/NotificationSettings';
import { CodeBlock } from './settings/parts';

export type SettingsTab =
  | 'general'
  | 'channels'
  | 'members'
  | 'api-keys'
  | 'signing-keys'
  | 'integrations'
  | 'notifications';

const TABS: { value: SettingsTab; label: string }[] = [
  { value: 'general', label: 'General' },
  { value: 'channels', label: 'Channels' },
  { value: 'members', label: 'Members' },
  { value: 'api-keys', label: 'API keys' },
  { value: 'signing-keys', label: 'Signing keys' },
  { value: 'integrations', label: 'Integrations' },
  { value: 'notifications', label: 'Notifications' },
];

const TAGGING_CODE = [
  '// Local, synchronous, no network call',
  'let ctx = shipmap.update_context();',
  'if let Some(release) = &ctx.release_id { crash_tool.set_tag("shipmap.release", release); }',
  'if let Some(rollout) = &ctx.rollout_id { crash_tool.set_tag("shipmap.rollout", rollout); }',
  'if let Some(channel) = &ctx.channel { crash_tool.set_tag("shipmap.channel", channel); }',
];

function Tagging() {
  return (
    <Panel sx={{ px: 2.5, py: 2.25 }}>
      <Stack direction="row" spacing={3}>
        <Stack spacing={0.75} sx={{ width: 340, flexShrink: 0 }}>
          <Typography sx={{ fontSize: 14, fontWeight: 600 }}>
            Tag crash reports in the app
          </Typography>
          <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
            The SDK knows which release and rollout installed the running build. Attach it to your
            crash tool's reports; nothing is sent to Shipmap.
          </Typography>
        </Stack>
        <Box sx={{ flexGrow: 1, minWidth: 0, bgcolor: tokens.sidebar }}>
          <Stack
            direction="row"
            sx={{
              px: 1.75,
              justifyContent: 'space-between',
              alignItems: 'center',
              borderBottom: '1px solid #262C36',
            }}
          >
            <Typography
              sx={{
                py: 1,
                fontSize: 12,
                fontWeight: 500,
                color: '#FFFFFF',
                borderBottom: `2px solid ${tokens.accent}`,
              }}
            >
              Rust SDK
            </Typography>
            <Box
              component="button"
              type="button"
              onClick={() => void navigator.clipboard?.writeText(TAGGING_CODE.join('\n'))}
              sx={{
                display: 'flex',
                gap: 0.75,
                alignItems: 'center',
                bgcolor: 'transparent',
                border: 0,
                cursor: 'pointer',
                color: '#7E8794',
                fontFamily: tokens.fontUi,
                fontSize: 11,
              }}
            >
              <Copy size={12} /> Copy
            </Box>
          </Stack>
          <CodeBlock lines={TAGGING_CODE} />
        </Box>
      </Stack>
    </Panel>
  );
}

function Integrations({ appId }: { appId: string }) {
  const [viewing, setViewing] = useState<WebhookEndpoint | null>(null);
  useEffect(() => setViewing(null), [appId]);
  if (viewing) {
    return <DeliveriesView endpoint={viewing} onBack={() => setViewing(null)} />;
  }
  return (
    <Stack spacing={3.5}>
      <IncomingWebhookSettings appId={appId} />
      <EventSettings appId={appId} onOpen={setViewing} />
      <Tagging />
    </Stack>
  );
}

export function SettingsPage({
  orgId,
  orgName,
  orgSlug,
  app,
  role,
  tab,
  onTab,
  currentUserId,
  onOpenChannels,
  onShowInstallations,
  onApplicationDeleted,
  onOrganizationDeleted,
}: {
  orgId: string;
  orgName: string;
  orgSlug: string;
  app: Application;
  role: RoleName | null;
  tab: SettingsTab;
  onTab: (tab: SettingsTab) => void;
  currentUserId: string;
  onOpenChannels: () => void;
  onShowInstallations: (token: EnrollmentToken) => void;
  onApplicationDeleted: (result: ApplicationDeletion) => void;
  onOrganizationDeleted: (result: OrganizationDeletion) => void;
}) {
  const manageApps = can(role, 'applications.manage');
  const visible = TABS.filter(
    (item) =>
      (item.value !== 'api-keys' || can(role, 'credentials.manage')) &&
      (item.value !== 'integrations' || manageApps),
  );
  const current = visible.some((item) => item.value === tab) ? tab : 'general';
  // The indicator is measured on mount; re-measure once the web fonts change the tab widths.
  const tabsAction = useRef<TabsActions>(null);
  useEffect(() => {
    void document.fonts.ready.then(() => tabsAction.current?.updateIndicator());
  }, [current]);

  return (
    <>
      <PageHeader breadcrumb={`${app.name}  /  Settings`} title="Settings">
        <Tabs
          action={tabsAction}
          value={current}
          onChange={(_event, value: SettingsTab) => onTab(value)}
          variant="scrollable"
        >
          {visible.map((item) => (
            <Tab key={item.value} value={item.value} label={item.label} />
          ))}
        </Tabs>
      </PageHeader>
      <PageBody gap={28}>
        {current === 'general' && (
          <>
            <ApplicationSettings appId={app.id} orgSlug={orgSlug} canManage={manageApps} />
            <OrganizationSettings
              orgId={orgId}
              name={orgName}
              slug={orgSlug}
              canManage={can(role, 'organization.manage')}
            />
            <DangerZone
              orgId={orgId}
              orgName={orgName}
              orgSlug={orgSlug}
              app={app}
              canDeleteApplication={manageApps}
              canDeleteOrganization={can(role, 'organization.manage')}
              onApplicationDeleted={onApplicationDeleted}
              onOrganizationDeleted={onOrganizationDeleted}
            />
          </>
        )}
        {current === 'channels' && (
          <>
            <ChannelSettings
              appId={app.id}
              appName={app.name}
              canManage={manageApps}
              onOpenChannels={onOpenChannels}
            />
            {can(role, 'credentials.manage') && (
              <EnrollmentTokenSettings
                appId={app.id}
                orgId={orgId}
                onShowInstallations={onShowInstallations}
              />
            )}
          </>
        )}
        {current === 'members' && (
          <MemberSettings
            orgId={orgId}
            orgName={orgName}
            appName={app.name}
            role={role}
            canManage={can(role, 'members.manage')}
            currentUserId={currentUserId}
          />
        )}
        {current === 'api-keys' && <ApiKeySettings appId={app.id} appName={app.name} />}
        {current === 'signing-keys' && <SigningKeySettings appId={app.id} canManage={manageApps} />}
        {current === 'integrations' && <Integrations appId={app.id} />}
        {current === 'notifications' && <NotificationSettings appId={app.id} appName={app.name} />}
      </PageBody>
    </>
  );
}

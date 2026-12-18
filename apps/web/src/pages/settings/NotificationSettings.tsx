import { Alert, Button, Stack, Switch, Typography } from '@mui/material';
import {
  NotificationSettingsSchema,
  type AlertKindName,
  type NotificationAlert,
  type NotificationSettings as Settings,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { MailX, Send } from 'lucide-react';
import { useState } from 'react';
import { api } from '../../api/client';
import { MutationError, useApiMutation, useOptimisticMutation } from '../../components/mutation';
import { QueryState } from '../../components/status';
import { useToast } from '../../components/toast';
import { Panel } from '../../components/ui';
import { tokens } from '../../theme';
import { SectionHeading } from './SectionHeading';
import { SettingRow, SettingsSection } from './parts';

const COPY: Record<AlertKindName, { title: string; help: string }> = {
  'rollout.paused': {
    title: 'Rollout paused',
    help: 'A health gate, a crash tool or a member paused a rollout on any channel. The email says who or what paused it and the numbers it saw.',
  },
  'rollout.completed': {
    title: 'Rollout completed',
    help: 'A rollout reached 100% of its channel and finished.',
  },
  'rollout.stopped': {
    title: 'Rollout stopped',
    help: 'A rollout was cancelled. Rollouts stopped by revoking or withdrawing their release come with the release alert.',
  },
  'rollout.started': {
    title: 'Rollout started',
    help: 'A rollout started or was scheduled to start.',
  },
  'release.revoked': {
    title: 'Release revoked or withdrawn',
    help: 'A release stopped being offered: revoked as unsafe, or withdrawn from a channel.',
  },
  'release.published': {
    title: 'Release published',
    help: 'A new release was published and can be rolled out.',
  },
  'api_key.expiring': {
    title: 'API key expiring',
    help: '7 days before a key of this application expires, and again on the day it does.',
  },
  'webhook.failing': {
    title: 'Webhook deliveries failing',
    help: 'An outbound webhook gave up on a delivery after about 22 hours of retries. At most one email per endpoint a day.',
  },
  'channel_head.expiring': {
    title: 'Channel head expiring',
    help: 'A channel’s signed head expires within 3 days, and again when it has expired. Builds that enforce freshness stop updating in that channel until a new head is signed.',
  },
};

const SECTIONS: {
  title: string;
  help: (appName: string) => string;
  badge?: string;
  alerts: AlertKindName[];
}[] = [
  {
    title: 'Rollouts',
    help: (appName) =>
      `Changes to rollouts on any channel of ${appName}. Stage advances are not emailed: subscribe a webhook to rollout.advanced to post them to chat.`,
    alerts: ['rollout.paused', 'rollout.completed', 'rollout.stopped', 'rollout.started'],
  },
  {
    title: 'Releases',
    help: (appName) => `Changes to releases of ${appName}.`,
    alerts: ['release.revoked', 'release.published'],
  },
  {
    title: 'Operations',
    help: () => 'Things that need an owner or admin before they break updates.',
    badge: 'Owners and admins',
    alerts: ['api_key.expiring', 'webhook.failing', 'channel_head.expiring'],
  },
];

function stateText(alert: NotificationAlert, saving: boolean): string {
  if (saving) return 'Saving…';
  if (!alert.enabled) return 'Off';
  return alert.default ? 'On · default for owners and admins' : 'On';
}

/**
 * The signed-in member's own email alerts for this application (ADR 0012
 * §4). Each switch saves on its own; the API decides which alerts the role
 * may get, this page only shows what it returns.
 */
export function NotificationSettings({ appId, appName }: { appId: string; appName: string }) {
  const toast = useToast();
  const queryKey = ['notifications', appId];
  const settings = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/notifications`, NotificationSettingsSchema, signal),
  });
  const [failed, setFailed] = useState<AlertKindName | null>(null);
  const toggle = useOptimisticMutation({
    queryKey,
    mutationFn: (input: { alert: AlertKindName; enabled: boolean }) =>
      api.send('PUT', `/v1/applications/${appId}/notifications/${input.alert}`, {
        enabled: input.enabled,
      }),
    apply: (data: Settings, input) => ({
      ...data,
      alerts: data.alerts.map((item) =>
        item.alert === input.alert ? { ...item, enabled: input.enabled } : item,
      ),
    }),
  });
  const sendTest = useApiMutation(
    (email: string) =>
      api.send('POST', `/v1/applications/${appId}/notifications/test`).then(() => email),
    [],
    (email) => toast(`Test email queued for ${email}`),
  );

  return (
    <QueryState query={settings}>
      {(data) => {
        const byAlert = new Map(data.alerts.map((item) => [item.alert, item]));
        return (
          <Stack spacing={3}>
            {!data.emailEnabled && (
              <Alert severity="warning" icon={<MailX size={16} />}>
                Email is off on this Shipmap instance, so no alerts are sent. Your choices are kept
                and take effect once the operator sets SMTP_URL, MAIL_FROM and PUBLIC_URL (see
                docs/operations.md).
              </Alert>
            )}
            <Stack spacing={1}>
              <SectionHeading
                title="Your email alerts"
                help={`About ${appName}, sent to ${data.email}. Only you see and change these; every member chooses their own. Each switch saves as you flip it.`}
                action={
                  <Button
                    variant="outlined"
                    startIcon={<Send size={14} />}
                    disabled={!data.emailEnabled || sendTest.isPending}
                    onClick={() => sendTest.mutate(data.email)}
                  >
                    Send a test email
                  </Button>
                }
              />
              <MutationError error={sendTest.error} />
            </Stack>
            {SECTIONS.map((section) => {
              const alerts = section.alerts.flatMap((kind) => {
                const item = byAlert.get(kind);
                return item ? [item] : [];
              });
              if (alerts.length === 0) return null;
              return (
                <SettingsSection
                  key={section.title}
                  title={section.title}
                  help={section.help(appName)}
                  badge={section.badge}
                >
                  <Panel>
                    {alerts.map((item, index) => {
                      const copy = COPY[item.alert];
                      const saving = toggle.isPending && toggle.variables.alert === item.alert;
                      return (
                        <SettingRow
                          key={item.alert}
                          title={copy.title}
                          help={copy.help}
                          last={index === alerts.length - 1}
                          error={
                            failed === item.alert
                              ? `Couldn't save “${copy.title}”. Check your connection and try again.`
                              : undefined
                          }
                        >
                          <Switch
                            checked={item.enabled}
                            onChange={(event) => {
                              setFailed(null);
                              toggle.mutate(
                                { alert: item.alert, enabled: event.target.checked },
                                { onError: () => setFailed(item.alert) },
                              );
                            }}
                            slotProps={{ input: { 'aria-label': copy.title } }}
                          />
                          <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                            {stateText(item, saving)}
                          </Typography>
                        </SettingRow>
                      );
                    })}
                  </Panel>
                </SettingsSection>
              );
            })}
          </Stack>
        );
      }}
    </QueryState>
  );
}

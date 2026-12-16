import { Box, Button, Stack, Typography } from '@mui/material';
import {
  ApiKeySchema,
  ChannelDistributionSchema,
  ReleaseSchema,
  SigningKeySchema,
  pageSchema,
  type Application,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import { api } from '../api/client';
import { CopyButton, Mono, Panel } from '../components/ui';
import { tokens } from '../theme';

const ApiKeyPage = pageSchema(ApiKeySchema);
const SigningKeyPage = pageSchema(SigningKeySchema);
const ReleasePage = pageSchema(ReleaseSchema);

function Code({ children }: { children: string }) {
  return (
    <Box sx={{ bgcolor: tokens.sidebar, px: 1.5, py: 1, alignSelf: 'flex-start' }}>
      <Mono size={11} color="#D5DAE1">
        {children}
      </Mono>
    </Box>
  );
}

function Step({
  number,
  done,
  title,
  children,
  action,
  last,
}: {
  number: number;
  done: boolean;
  title: string;
  children: ReactNode;
  action?: ReactNode;
  last?: boolean;
}) {
  return (
    <Stack
      direction="row"
      spacing={2}
      sx={{ px: 2.75, py: 2.25, borderBottom: last ? 0 : `1px solid ${tokens.border}` }}
    >
      <Box
        sx={{
          width: 26,
          height: 26,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          border: `1px solid ${done ? tokens.success : tokens.borderStrong}`,
          bgcolor: done ? tokens.success : tokens.surface,
        }}
      >
        {done ? (
          <Check size={14} color="#FFFFFF" />
        ) : (
          <Mono color={tokens.textSecondary}>{number}</Mono>
        )}
      </Box>
      <Stack spacing={0.75} sx={{ flexGrow: 1, minWidth: 0 }}>
        <Typography sx={{ fontWeight: 600, color: done ? tokens.textSecondary : tokens.ink }}>
          {title}
        </Typography>
        <Box sx={{ fontSize: 12, color: tokens.textSecondary, lineHeight: 1.5 }}>{children}</Box>
      </Stack>
      {action && !done && <Box sx={{ flexShrink: 0 }}>{action}</Box>}
    </Stack>
  );
}

/**
 * First-release checklist shown on Overview until the application has a
 * published release. Each step is marked done from the application's data.
 */
export function GetStarted({
  app,
  canManageKeys,
  onOpenSettings,
  onOpenChannels,
}: {
  app: Application;
  canManageKeys: boolean;
  onOpenSettings: (tab: 'api-keys' | 'signing-keys') => void;
  onOpenChannels: () => void;
}) {
  const apiKeys = useQuery({
    queryKey: ['api-keys', app.id],
    enabled: canManageKeys,
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/api-keys?limit=100`, ApiKeyPage, signal),
  });
  const signingKeys = useQuery({
    queryKey: ['signing-keys', app.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/signing-keys?limit=100`, SigningKeyPage, signal),
  });
  const releases = useQuery({
    queryKey: ['releases', app.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/releases?limit=100`, ReleasePage, signal),
  });
  const distribution = useQuery({
    queryKey: ['distribution', app.defaultChannelId],
    enabled: app.defaultChannelId !== null,
    queryFn: ({ signal }) =>
      api.get(
        `/v1/channels/${app.defaultChannelId ?? ''}/distribution`,
        ChannelDistributionSchema,
        signal,
      ),
  });
  const hasKey = apiKeys.data?.items.some((key) => key.revokedAt === null) ?? false;
  const hasSigningKey = signingKeys.data?.items.some((key) => key.status === 'active') ?? false;
  const published = releases.data?.items.some((release) => release.status !== 'draft') ?? false;
  const offering = Boolean(distribution.data?.baseline ?? distribution.data?.activeRollout);

  return (
    <Stack direction="row" spacing={4} sx={{ alignItems: 'flex-start' }}>
      <Stack spacing={2} sx={{ flexGrow: 1, minWidth: 0 }}>
        <Typography sx={{ fontSize: 16, fontWeight: 600 }}>
          From nothing to a first update
        </Typography>
        <Panel>
          <Step number={1} done title="Application and stable channel created">
            Done.
          </Step>
          <Step
            number={2}
            done={hasKey}
            title="Create a CI API key"
            action={
              canManageKeys && (
                <Button variant="outlined" onClick={() => onOpenSettings('api-keys')}>
                  Create key
                </Button>
              )
            }
          >
            Settings → CI API keys. Give it <code>releases.read</code>, <code>releases.write</code>{' '}
            and <code>releases.publish</code>; store the secret in your pipeline as{' '}
            <code>SHIPMAP_API_KEY</code>.
          </Step>
          <Step
            number={3}
            done={hasSigningKey}
            title="Register a signing key"
            action={
              canManageKeys && (
                <Button variant="outlined" onClick={() => onOpenSettings('signing-keys')}>
                  Register key
                </Button>
              )
            }
          >
            <Stack spacing={1}>
              <span>Generate it where you build, register only the public half.</span>
              <Code>$ shipmap key generate --out release.key</Code>
            </Stack>
          </Step>
          <Step number={4} done={published} title="Publish the first release from CI">
            <Stack spacing={1}>
              <span>
                The pipeline creates the release, uploads the signed installer and publishes the
                manifest.
              </span>
              <Code>{`$ shipmap release create --app ${app.id} --version 1.0.0`}</Code>
            </Stack>
          </Step>
          <Step
            number={5}
            done={offering}
            title="Start a rollout"
            last
            action={
              <Button variant="outlined" onClick={onOpenChannels}>
                Open Channels
              </Button>
            }
          >
            Channels → Stable. Until then installations are not offered anything.
          </Step>
        </Panel>
      </Stack>
      <Panel sx={{ width: 360, flexShrink: 0, px: 2.75, py: 2.5 }}>
        <Stack spacing={1.25}>
          <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.textSecondary }}>
            Application ID
          </Typography>
          <Stack
            direction="row"
            sx={{
              justifyContent: 'space-between',
              alignItems: 'center',
              bgcolor: tokens.surfaceSunken,
              px: 1.5,
              py: 0.75,
            }}
          >
            <Mono size={11}>{app.id}</Mono>
            <CopyButton value={app.id} label="Copy application ID" />
          </Stack>
          <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
            Embed it in the desktop build's SDK configuration. It is public: it only lets
            installations register and ask for updates.
          </Typography>
        </Stack>
      </Panel>
    </Stack>
  );
}

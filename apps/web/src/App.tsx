import {
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  Stack,
  Typography,
} from '@mui/material';
import {
  ApplicationSchema,
  MeResponseSchema,
  OrganizationSchema,
  pageSchema,
  type Application,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { Route as RouteIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from './api/client';
import { can } from './auth/permissions';
import { AUTH_PATHS, authRouteOf, type AuthRoute } from './auth/routes';
import { useSession } from './auth/session';
import { AccountDialog } from './components/AccountDialog';
import { MutationError, useApiMutation } from './components/mutation';
import { Sidebar, type PageName } from './components/Sidebar';
import { useToast } from './components/toast';
import { Field, PageBody, PageHeader, Panel } from './components/ui';
import { ApplicationsPage, NewApplicationDialog } from './pages/ApplicationsPage';
import { AuditPage } from './pages/AuditPage';
import { ChannelsPage } from './pages/ChannelsPage';
import { InstallationsPage } from './pages/InstallationsPage';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage, type HealthScope } from './pages/OverviewPage';
import { ReleasesPage } from './pages/ReleasesPage';
import { SettingsPage, type SettingsTab } from './pages/SettingsPage';
import { tokens } from './theme';

const ApplicationPage = pageSchema(ApplicationSchema);
const APP_KEY = 'shipmap.application';

function NewOrganizationDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const create = useApiMutation(
    () => api.post('/v1/organizations', { slug, name }, OrganizationSchema),
    [['me']],
    (organization) => {
      setSlug('');
      setName('');
      onCreated(organization.id);
      onClose();
    },
  );
  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth={false}
      slotProps={{ paper: { sx: { width: 460 } } }}
    >
      <Stack spacing={0.75} sx={{ px: 3.5, pt: 3, pb: 1 }}>
        <Typography sx={{ fontSize: 18, fontWeight: 600 }}>New organization</Typography>
        <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
          Separate members, applications and audit log. You become its owner.
        </Typography>
      </Stack>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          <Field
            label="Slug"
            value={slug}
            help="Lowercase letters, digits and hyphens."
            onChange={(e) => setSlug(e.target.value)}
          />
          <MutationError error={create.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disabled={!slug || !name || create.isPending}
          onClick={() => create.mutate(undefined)}
        >
          Create organization
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function Dashboard() {
  const { logout } = useSession();
  const toast = useToast();
  const me = useQuery({
    queryKey: ['me'],
    queryFn: ({ signal }) => api.get('/v1/me', MeResponseSchema, signal),
  });
  const [orgId, setOrgId] = useState<string | null>(null);
  const [appId, setAppId] = useState<string | null>(() => localStorage.getItem(APP_KEY));
  const [page, setPage] = useState<PageName>('overview');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [creatingApp, setCreatingApp] = useState(false);
  const [justCreated, setJustCreated] = useState<string | null>(null);
  const [healthScope, setHealthScope] = useState<HealthScope>({ kind: 'all' });
  const [accountOpen, setAccountOpen] = useState(false);

  const memberships = me.data?.memberships ?? [];
  const firstOrg = memberships[0]?.organizationId ?? null;
  useEffect(() => {
    if (!orgId || !memberships.some((m) => m.organizationId === orgId)) {
      setOrgId(firstOrg);
    }
  }, [orgId, firstOrg, memberships]);
  const membership = memberships.find((m) => m.organizationId === orgId);
  const role = membership?.role ?? null;

  const apps = useQuery({
    queryKey: ['applications', orgId],
    enabled: orgId !== null,
    queryFn: ({ signal }) =>
      api.get(`/v1/organizations/${orgId ?? ''}/applications?limit=100`, ApplicationPage, signal),
  });
  const applications = apps.data?.items ?? [];
  const firstApp = applications[0]?.id ?? null;
  useEffect(() => {
    if (apps.data && !apps.data.items.some((app) => app.id === appId)) {
      setAppId(firstApp);
      if (firstApp === null) {
        setPage('applications');
      }
    }
  }, [apps.data, appId, firstApp]);
  useEffect(() => {
    if (appId) {
      localStorage.setItem(APP_KEY, appId);
    }
  }, [appId]);
  const app = applications.find((item) => item.id === appId) ?? null;
  useEffect(() => {
    setHealthScope({ kind: 'all' });
  }, [appId]);

  const visiblePages: PageName[] = [
    'overview',
    'releases',
    'channels',
    ...(can(role, 'metrics.read') ? (['installations'] as const) : []),
    ...(can(role, 'audit.read') ? (['audit'] as const) : []),
    'settings',
  ];
  const current: PageName =
    page === 'applications' || !app
      ? 'applications'
      : visiblePages.includes(page)
        ? page
        : 'overview';

  const openSettings = (tab: SettingsTab) => {
    setSettingsTab(tab);
    setPage('settings');
  };
  const created = (application: Application) => {
    setCreatingApp(false);
    setAppId(application.id);
    setJustCreated(application.id);
    setPage('overview');
    toast('Application created with a stable channel');
  };

  if (me.isPending) {
    return (
      <Stack sx={{ minHeight: '100vh', alignItems: 'center', justifyContent: 'center' }}>
        <CircularProgress />
      </Stack>
    );
  }
  if (me.isError) {
    return (
      <Stack sx={{ minHeight: '100vh', alignItems: 'center', justifyContent: 'center', gap: 2 }}>
        <Typography color="error">{me.error.message}</Typography>
        <Button variant="outlined" onClick={() => void me.refetch()}>
          Retry
        </Button>
      </Stack>
    );
  }

  const data = me.data;
  return (
    <Box sx={{ display: 'flex', minHeight: '100vh', bgcolor: tokens.bg }}>
      <Sidebar
        me={data}
        orgId={orgId}
        role={role}
        applications={applications}
        appId={app?.id ?? null}
        page={current}
        visiblePages={visiblePages}
        canCreateApplication={can(role, 'applications.manage')}
        onPage={(next) => {
          setJustCreated(null);
          setPage(next);
        }}
        onOrganization={(id) => {
          if (id !== orgId) {
            setOrgId(id);
            setAppId(null);
            setPage('applications');
          }
        }}
        onApplication={(id) => {
          setJustCreated(null);
          setAppId(id);
          if (page === 'applications') {
            setPage('overview');
          }
        }}
        onNewOrganization={() => setCreatingOrg(true)}
        onNewApplication={() => setCreatingApp(true)}
        onAccount={() => setAccountOpen(true)}
        onSignOut={() => void logout()}
      />
      <Box component="main" sx={{ flexGrow: 1, minWidth: 0 }}>
        {data.memberships.length === 0 || !orgId || !membership ? (
          <>
            <PageHeader breadcrumb="Shipmap" title="Welcome" />
            <PageBody>
              <Panel padded>
                <Stack spacing={2} sx={{ alignItems: 'flex-start' }}>
                  <Typography>You are not a member of any organization yet.</Typography>
                  <Button variant="contained" onClick={() => setCreatingOrg(true)}>
                    Create an organization
                  </Button>
                </Stack>
              </Panel>
            </PageBody>
          </>
        ) : current === 'applications' || !app ? (
          <ApplicationsPage
            organizationName={membership.organizationName}
            applications={apps}
            appId={app?.id ?? null}
            canCreate={can(role, 'applications.manage')}
            onOpen={(id) => {
              setAppId(id);
              setJustCreated(null);
              setPage('overview');
            }}
            onNew={() => setCreatingApp(true)}
          />
        ) : current === 'overview' ? (
          <OverviewPage
            app={app}
            role={role}
            justCreated={justCreated === app.id}
            scope={healthScope}
            onScope={setHealthScope}
            onOpenSettings={openSettings}
            onOpenChannels={() => setPage('channels')}
          />
        ) : current === 'releases' ? (
          <ReleasesPage app={app} canPublish={can(role, 'releases.publish')} />
        ) : current === 'channels' ? (
          <ChannelsPage
            app={app}
            orgId={orgId}
            onOpenReleases={() => setPage('releases')}
            canPublish={can(role, 'releases.publish')}
            canManage={can(role, 'applications.manage')}
            onNewChannel={() => openSettings('channels')}
            onViewHealth={(rollout, channel) => {
              setHealthScope({
                kind: 'rollout',
                id: rollout.id,
                version: rollout.version,
                channel,
              });
              setPage('overview');
            }}
          />
        ) : current === 'installations' ? (
          <InstallationsPage
            app={app}
            canManage={can(role, 'applications.manage')}
            onOpenSettings={() => openSettings('general')}
          />
        ) : current === 'audit' ? (
          <AuditPage
            orgId={orgId}
            orgName={membership.organizationName}
            applications={applications}
            currentUserId={data.user.id}
          />
        ) : (
          <SettingsPage
            orgId={orgId}
            orgName={membership.organizationName}
            orgSlug={membership.organizationSlug}
            app={app}
            role={role}
            tab={settingsTab}
            onTab={setSettingsTab}
            currentUserId={data.user.id}
            onOpenChannels={() => setPage('channels')}
          />
        )}
      </Box>
      <AccountDialog
        open={accountOpen}
        email={data.user.email}
        onClose={() => setAccountOpen(false)}
      />
      <NewOrganizationDialog
        open={creatingOrg}
        onClose={() => setCreatingOrg(false)}
        onCreated={(id) => {
          setOrgId(id);
          setAppId(null);
          setPage('applications');
        }}
      />
      {orgId && membership && (
        <NewApplicationDialog
          open={creatingApp}
          orgId={orgId}
          organizationSlug={membership.organizationSlug}
          onClose={() => setCreatingApp(false)}
          onCreated={created}
        />
      )}
    </Box>
  );
}

/**
 * Signed out, every path shows the sign-in pages; signed in, only reset and
 * activation links do (with a note naming who is signed in), since a link may
 * belong to another account. The dashboard itself lives at `/`.
 */
export function App() {
  const { status } = useSession();
  const [path, setPath] = useState(() => window.location.pathname);
  const route = authRouteOf(path);
  const linkPage = route === 'reset' || route === 'activate';
  const me = useQuery({
    queryKey: ['me'],
    queryFn: ({ signal }) => api.get('/v1/me', MeResponseSchema, signal),
    enabled: status === 'signed-in' && linkPage,
  });
  const navigate = (next: AuthRoute) => {
    const target = AUTH_PATHS[next];
    if (window.location.pathname !== target) {
      window.history.replaceState(null, '', target);
    }
    setPath(target);
  };
  useEffect(() => {
    if (status === 'signed-in' && !linkPage && window.location.pathname !== '/') {
      window.history.replaceState(null, '', '/');
    }
  }, [status, linkPage]);

  if (status === 'restoring') {
    return (
      <Stack
        spacing={1.5}
        sx={{ minHeight: '100vh', alignItems: 'center', justifyContent: 'center' }}
      >
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <RouteIcon size={18} color={tokens.ink} aria-hidden />
          <Typography sx={{ fontSize: 16, fontWeight: 600 }}>Shipmap</Typography>
        </Stack>
        <CircularProgress size={20} aria-label="Restoring your session" />
      </Stack>
    );
  }
  if (status === 'signed-in' && !linkPage) {
    return <Dashboard />;
  }
  return (
    <LoginPage
      route={route ?? 'sign-in'}
      onNavigate={navigate}
      signedInAs={status === 'signed-in' ? (me.data?.user.displayName ?? '…') : null}
    />
  );
}

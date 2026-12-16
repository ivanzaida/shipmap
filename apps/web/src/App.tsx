import {
  AppBar,
  Box,
  Button,
  CircularProgress,
  Container,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Paper,
  Stack,
  Tab,
  Tabs,
  TextField,
  Toolbar,
  Typography,
} from '@mui/material';
import {
  ApplicationSchema,
  MeResponseSchema,
  OrganizationSchema,
  pageSchema,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from './api/client';
import { can } from './auth/permissions';
import { useSession } from './auth/session';
import { AccountDialog } from './components/AccountDialog';
import { MutationError, useApiMutation } from './components/mutation';
import { QueryState } from './components/status';
import { AuditPage } from './pages/AuditPage';
import { ChannelsPage } from './pages/ChannelsPage';
import { InstallationsPage } from './pages/InstallationsPage';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { ReleasesPage } from './pages/ReleasesPage';
import { SettingsPage } from './pages/SettingsPage';

const ApplicationPage = pageSchema(ApplicationSchema);
const TABS = ['overview', 'releases', 'channels', 'installations', 'audit', 'settings'] as const;
type TabName = (typeof TABS)[number];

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
    <Dialog open={open} onClose={onClose}>
      <DialogTitle>New organization</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <TextField
            size="small"
            label="Slug"
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
          />
          <TextField
            size="small"
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <MutationError error={create.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="contained"
          disabled={!slug || !name || create.isPending}
          onClick={() => create.mutate(undefined)}
        >
          Create
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function Dashboard() {
  const { logout } = useSession();
  const me = useQuery({
    queryKey: ['me'],
    queryFn: ({ signal }) => api.get('/v1/me', MeResponseSchema, signal),
  });
  const [orgId, setOrgId] = useState<string | null>(null);
  const [appId, setAppId] = useState<string | null>(null);
  const [tab, setTab] = useState<TabName>('overview');
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);

  const memberships = me.data?.memberships ?? [];
  const firstOrg = memberships[0]?.organizationId ?? null;
  useEffect(() => {
    if (!orgId || !memberships.some((m) => m.organizationId === orgId)) {
      setOrgId(firstOrg);
    }
  }, [orgId, firstOrg, memberships]);
  const role = memberships.find((m) => m.organizationId === orgId)?.role ?? null;

  const apps = useQuery({
    queryKey: ['applications', orgId],
    enabled: orgId !== null,
    queryFn: ({ signal }) =>
      api.get(`/v1/organizations/${orgId ?? ''}/applications?limit=100`, ApplicationPage, signal),
  });
  const firstApp = apps.data?.items[0]?.id ?? null;
  useEffect(() => {
    if (apps.data && !apps.data.items.some((app) => app.id === appId)) {
      setAppId(firstApp);
    }
  }, [apps.data, appId, firstApp]);

  const visibleTabs = TABS.filter(
    (name) =>
      (name !== 'audit' || can(role, 'audit.read')) &&
      (name !== 'installations' || can(role, 'metrics.read')),
  );

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'grey.50' }}>
      <AppBar position="static" elevation={0}>
        <Toolbar sx={{ gap: 2 }}>
          <Typography variant="h6" component="h1" sx={{ flexGrow: 1 }}>
            Shipmap
          </Typography>
          {me.data && memberships.length > 0 && (
            <TextField
              select
              size="small"
              label="Organization"
              value={orgId ?? ''}
              onChange={(event) => {
                if (event.target.value === '__new__') {
                  setCreatingOrg(true);
                } else {
                  setOrgId(event.target.value);
                }
              }}
              sx={{ minWidth: 180, bgcolor: 'background.paper', borderRadius: 1 }}
            >
              {memberships.map((m) => (
                <MenuItem key={m.organizationId} value={m.organizationId}>
                  {m.organizationName} · {m.role}
                </MenuItem>
              ))}
              <MenuItem value="__new__">+ New organization</MenuItem>
            </TextField>
          )}
          {apps.data && apps.data.items.length > 0 && (
            <TextField
              select
              size="small"
              label="Application"
              value={appId ?? ''}
              onChange={(event) => setAppId(event.target.value)}
              sx={{ minWidth: 180, bgcolor: 'background.paper', borderRadius: 1 }}
            >
              {apps.data.items.map((app) => (
                <MenuItem key={app.id} value={app.id}>
                  {app.name}
                </MenuItem>
              ))}
            </TextField>
          )}
          <Button
            color="inherit"
            sx={{ textTransform: 'none' }}
            onClick={() => setAccountOpen(true)}
          >
            {me.data?.user.email}
          </Button>
          <Button color="inherit" onClick={() => void logout()}>
            Sign out
          </Button>
        </Toolbar>
      </AppBar>
      <Container maxWidth="lg" sx={{ py: 3 }}>
        <QueryState query={me}>
          {(data) =>
            data.memberships.length === 0 ? (
              <Paper variant="outlined" sx={{ p: 3 }}>
                <Stack spacing={2}>
                  <Typography>You are not a member of any organization yet.</Typography>
                  <Button
                    variant="contained"
                    sx={{ alignSelf: 'flex-start' }}
                    onClick={() => setCreatingOrg(true)}
                  >
                    Create an organization
                  </Button>
                </Stack>
              </Paper>
            ) : (
              <Paper variant="outlined">
                <Tabs
                  value={visibleTabs.includes(tab) ? tab : 'overview'}
                  onChange={(_event, value: TabName) => setTab(value)}
                  variant="scrollable"
                >
                  {visibleTabs.map((name) => (
                    <Tab key={name} value={name} label={name[0]?.toUpperCase() + name.slice(1)} />
                  ))}
                </Tabs>
                <Box sx={{ p: 3 }}>
                  {tab === 'audit' && orgId && can(role, 'audit.read') ? (
                    <AuditPage orgId={orgId} />
                  ) : tab === 'settings' && orgId ? (
                    <SettingsPage
                      orgId={orgId}
                      appId={appId}
                      role={role}
                      currentUserId={data.user.id}
                      onApplicationCreated={setAppId}
                    />
                  ) : appId ? (
                    <>
                      {tab === 'overview' &&
                        (can(role, 'metrics.read') ? (
                          <OverviewPage appId={appId} />
                        ) : (
                          <Typography color="text.secondary">
                            Update metrics are available to analysts, publishers, admins and owners.
                            Your role ({role ?? 'none'}) can browse releases, channels and
                            installations.
                          </Typography>
                        ))}
                      {tab === 'releases' && (
                        <ReleasesPage appId={appId} canPublish={can(role, 'releases.publish')} />
                      )}
                      {tab === 'channels' && (
                        <ChannelsPage appId={appId} canPublish={can(role, 'releases.publish')} />
                      )}
                      {tab === 'installations' && can(role, 'metrics.read') && (
                        <InstallationsPage appId={appId} />
                      )}
                    </>
                  ) : (
                    <QueryState query={apps}>
                      {() => (
                        <Typography color="text.secondary">
                          This organization has no applications yet
                          {can(role, 'applications.manage') ? ': create one under Settings.' : '.'}
                        </Typography>
                      )}
                    </QueryState>
                  )}
                </Box>
              </Paper>
            )
          }
        </QueryState>
      </Container>
      <AccountDialog
        open={accountOpen}
        email={me.data?.user.email ?? ''}
        onClose={() => setAccountOpen(false)}
      />
      <NewOrganizationDialog
        open={creatingOrg}
        onClose={() => setCreatingOrg(false)}
        onCreated={setOrgId}
      />
    </Box>
  );
}

export function App() {
  const { status } = useSession();
  if (status === 'restoring') {
    return (
      <Stack sx={{ minHeight: '100vh', alignItems: 'center', justifyContent: 'center' }}>
        <CircularProgress />
      </Stack>
    );
  }
  return status === 'signed-in' ? <Dashboard /> : <LoginPage />;
}

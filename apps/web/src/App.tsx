import {
  AppBar,
  Box,
  Button,
  CircularProgress,
  Container,
  MenuItem,
  Paper,
  Stack,
  Tab,
  Tabs,
  TextField,
  Toolbar,
  Typography,
} from '@mui/material';
import { ApplicationSchema, MeResponseSchema, pageSchema } from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from './api/client';
import { useSession } from './auth/session';
import { QueryState } from './components/status';
import { AuditPage } from './pages/AuditPage';
import { ChannelsPage } from './pages/ChannelsPage';
import { InstallationsPage } from './pages/InstallationsPage';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { ReleasesPage } from './pages/ReleasesPage';

const ApplicationPage = pageSchema(ApplicationSchema);
const TABS = ['overview', 'releases', 'channels', 'installations', 'audit'] as const;
type TabName = (typeof TABS)[number];

function Dashboard() {
  const { logout } = useSession();
  const me = useQuery({
    queryKey: ['me'],
    queryFn: ({ signal }) => api.get('/v1/me', MeResponseSchema, signal),
  });
  const [orgId, setOrgId] = useState<string | null>(null);
  const [appId, setAppId] = useState<string | null>(null);
  const [tab, setTab] = useState<TabName>('overview');

  const firstOrg = me.data?.memberships[0]?.organizationId ?? null;
  useEffect(() => {
    if (!orgId && firstOrg) {
      setOrgId(firstOrg);
    }
  }, [orgId, firstOrg]);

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

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'grey.50' }}>
      <AppBar position="static" elevation={0}>
        <Toolbar sx={{ gap: 2 }}>
          <Typography variant="h6" component="h1" sx={{ flexGrow: 1 }}>
            Shipmap
          </Typography>
          {me.data && (
            <TextField
              select
              size="small"
              label="Organization"
              value={orgId ?? ''}
              onChange={(event) => setOrgId(event.target.value)}
              sx={{ minWidth: 180, bgcolor: 'background.paper', borderRadius: 1 }}
            >
              {me.data.memberships.map((m) => (
                <MenuItem key={m.organizationId} value={m.organizationId}>
                  {m.organizationName} · {m.role}
                </MenuItem>
              ))}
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
          <Typography variant="body2">{me.data?.user.email}</Typography>
          <Button color="inherit" onClick={() => void logout()}>
            Sign out
          </Button>
        </Toolbar>
      </AppBar>
      <Container maxWidth="lg" sx={{ py: 3 }}>
        <QueryState query={me} empty={(data) => data.memberships.length === 0}>
          {() => (
            <Paper variant="outlined">
              <Tabs
                value={tab}
                onChange={(_event, value: TabName) => setTab(value)}
                variant="scrollable"
              >
                {TABS.map((name) => (
                  <Tab key={name} value={name} label={name[0]?.toUpperCase() + name.slice(1)} />
                ))}
              </Tabs>
              <Box sx={{ p: 3 }}>
                {tab === 'audit' && orgId ? (
                  <AuditPage orgId={orgId} />
                ) : appId ? (
                  <>
                    {tab === 'overview' && <OverviewPage appId={appId} />}
                    {tab === 'releases' && <ReleasesPage appId={appId} />}
                    {tab === 'channels' && <ChannelsPage appId={appId} />}
                    {tab === 'installations' && <InstallationsPage appId={appId} />}
                  </>
                ) : (
                  <QueryState query={apps}>
                    {() => (
                      <Typography color="text.secondary">
                        This organization has no applications yet.
                      </Typography>
                    )}
                  </QueryState>
                )}
              </Box>
            </Paper>
          )}
        </QueryState>
      </Container>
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

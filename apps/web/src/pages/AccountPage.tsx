import {
  Box,
  Button,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import {
  AuthSessionListSchema,
  RevokedSessionsResponseSchema,
  type AuthSession,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import {
  KeyRound,
  Laptop,
  LogOut,
  Monitor,
  Smartphone,
  Tablet,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../api/client';
import { MutationError, useApiMutation } from '../components/mutation';
import { QueryState } from '../components/status';
import { useToast } from '../components/toast';
import { Mono, PageBody, PageHeader, Panel, StatusBadge } from '../components/ui';
import { tokens } from '../theme';
import { SettingsSection, dayMonthTime, settingsTableSx } from './settings/parts';

/** "Chrome on Windows" and an icon, from the User-Agent sent at sign-in. */
export function deviceOf(userAgent: string | null): { label: string; icon: LucideIcon } {
  if (!userAgent) {
    return { label: 'Unknown browser', icon: Monitor };
  }
  const ua = userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : 'A browser';
  const [os, icon]: [string, LucideIcon] = /iPhone/.test(ua)
    ? ['iPhone', Smartphone]
    : /iPad/.test(ua)
      ? ['iPad', Tablet]
      : /Android/.test(ua)
        ? ['Android', /Mobile/.test(ua) ? Smartphone : Tablet]
        : /Windows/.test(ua)
          ? ['Windows', Monitor]
          : /Mac OS X|Macintosh/.test(ua)
            ? ['macOS', Laptop]
            : /CrOS/.test(ua)
              ? ['ChromeOS', Laptop]
              : /Linux/.test(ua)
                ? ['Linux', Monitor]
                : ['an unknown system', Monitor];
  return { label: `${browser} on ${os}`, icon };
}

/**
 * Your account: the caller's own sign-ins (ADR 0018) and the password. Nobody
 * sees another person's sessions here.
 */
export function AccountPage({
  email,
  onChangePassword,
}: {
  email: string;
  onChangePassword: () => void;
}) {
  const toast = useToast();
  const sessions = useQuery({
    queryKey: ['my-sessions'],
    queryFn: ({ signal }) => api.get('/v1/me/sessions', AuthSessionListSchema, signal),
  });
  const signOut = useApiMutation(
    (session: AuthSession) => api.send('DELETE', `/v1/me/sessions/${session.id}`),
    [['my-sessions']],
  );
  const signOutOthers = useApiMutation(
    () => api.post('/v1/me/sessions/revoke-others', {}, RevokedSessionsResponseSchema),
    [['my-sessions']],
    (result) =>
      toast(
        result.revokedSessions === 1
          ? '1 other session was signed out.'
          : `${result.revokedSessions} other sessions were signed out.`,
      ),
  );
  const others = sessions.data?.items.filter((session) => !session.current).length ?? 0;

  return (
    <>
      <PageHeader breadcrumb={email} title="Your account" />
      <PageBody gap={28}>
        <Box sx={{ maxWidth: 900 }}>
          <SettingsSection
            title="Sessions"
            help="Where you are signed in to this dashboard. Signing a session out ends it at once; that browser has to sign in again. Sessions end on their own after 14 days without use or 30 days in all. CI tools use API keys, which are not listed here."
            action={
              <Button
                variant="outlined"
                startIcon={<LogOut />}
                disabled={others === 0 || signOutOthers.isPending}
                onClick={() => signOutOthers.mutate(undefined)}
              >
                Sign out other sessions
              </Button>
            }
          >
            <QueryState query={sessions}>
              {(list) => (
                <Panel>
                  <Table sx={settingsTableSx}>
                    <TableHead>
                      <TableRow>
                        <TableCell>Device</TableCell>
                        <TableCell sx={{ width: 150 }}>Signed in</TableCell>
                        <TableCell sx={{ width: 150 }}>Last active</TableCell>
                        <TableCell sx={{ width: 120 }} />
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {[...list.items]
                        .sort((a, b) => Number(b.current) - Number(a.current))
                        .map((session) => {
                          const device = deviceOf(session.userAgent);
                          return (
                            <TableRow key={session.id} sx={{ height: 60 }}>
                              <TableCell>
                                <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
                                  <Box
                                    sx={{
                                      width: 32,
                                      height: 32,
                                      flexShrink: 0,
                                      bgcolor: tokens.surfaceSunken,
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                    }}
                                  >
                                    <device.icon size={16} color={tokens.textSecondary} />
                                  </Box>
                                  <Typography sx={{ fontSize: 13, fontWeight: 600 }}>
                                    {device.label}
                                  </Typography>
                                  {session.current && (
                                    <StatusBadge tone="success" label="this session" />
                                  )}
                                </Stack>
                              </TableCell>
                              <TableCell>
                                <Mono size={12} color={tokens.textSecondary}>
                                  {dayMonthTime(session.createdAt)}
                                </Mono>
                              </TableCell>
                              <TableCell>
                                <Mono
                                  size={12}
                                  color={session.current ? tokens.success : tokens.textSecondary}
                                >
                                  {session.current
                                    ? 'now'
                                    : session.lastUsedAt
                                      ? dayMonthTime(session.lastUsedAt)
                                      : '—'}
                                </Mono>
                              </TableCell>
                              <TableCell align="right">
                                {session.current ? (
                                  <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
                                    you are here
                                  </Typography>
                                ) : (
                                  <Button
                                    variant="outlined"
                                    size="small"
                                    disabled={signOut.isPending}
                                    onClick={() =>
                                      signOut.mutate(session, {
                                        onSuccess: () => toast(`Signed out ${device.label}.`),
                                      })
                                    }
                                  >
                                    Sign out
                                  </Button>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                    </TableBody>
                  </Table>
                </Panel>
              )}
            </QueryState>
            <MutationError error={signOut.error ?? signOutOthers.error} />
          </SettingsSection>
        </Box>
        <Panel sx={{ maxWidth: 900 }}>
          <Stack
            direction="row"
            spacing={3}
            sx={{ alignItems: 'center', justifyContent: 'space-between', px: 2.5, py: 2 }}
          >
            <Stack spacing={0.5}>
              <Typography sx={{ fontSize: 13, fontWeight: 600 }}>Password</Typography>
              <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                Changing it keeps this session and signs out the others.
              </Typography>
            </Stack>
            <Button variant="outlined" startIcon={<KeyRound />} onClick={onChangePassword}>
              Change password
            </Button>
          </Stack>
        </Panel>
      </PageBody>
    </>
  );
}

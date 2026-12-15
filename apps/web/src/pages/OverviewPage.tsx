import {
  Card,
  CardContent,
  Grid,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { MetricsOverviewSchema, UpdateMetricsSchema } from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { api } from '../api/client';
import { QueryState, formatBps, formatDate } from '../components/status';

function Stat({ label, value, caption }: { label: string; value: ReactNode; caption: string }) {
  return (
    <Card variant="outlined">
      <CardContent>
        <Typography variant="overline" color="text.secondary">
          {label}
        </Typography>
        <Typography variant="h4">{value}</Typography>
        <Typography variant="caption" color="text.secondary">
          {caption}
        </Typography>
      </CardContent>
    </Card>
  );
}

/** Adoption and update health. Every share shows its denominator and window. */
export function OverviewPage({ appId }: { appId: string }) {
  const [days, setDays] = useState(7);
  const overview = useQuery({
    queryKey: ['metrics-overview', appId, days],
    queryFn: ({ signal }) =>
      api.get(
        `/v1/applications/${appId}/metrics/overview?windowDays=${days}`,
        MetricsOverviewSchema,
        signal,
      ),
  });
  const updates = useQuery({
    queryKey: ['metrics-updates', appId, days],
    queryFn: ({ signal }) =>
      api.get(
        `/v1/applications/${appId}/metrics/updates?windowDays=${days}`,
        UpdateMetricsSchema,
        signal,
      ),
  });

  return (
    <Stack spacing={3}>
      <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
        <Typography variant="h6" sx={{ flexGrow: 1 }}>
          Overview
        </Typography>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={days}
          onChange={(_event, value: number | null) => value && setDays(value)}
          aria-label="Metrics window"
        >
          {[1, 7, 30].map((value) => (
            <ToggleButton key={value} value={value}>
              {value}d
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      </Stack>

      <QueryState query={overview}>
        {(data) => (
          <Stack spacing={2}>
            <Grid container spacing={2}>
              <Grid size={{ xs: 12, md: 4 }}>
                <Stat
                  label="Active installations"
                  value={data.activeInstallations}
                  caption={`Seen in the last ${data.window.days} days · ${data.registeredInstallations} registered`}
                />
              </Grid>
            </Grid>
            <Typography variant="subtitle1">Version adoption</Typography>
            <Typography variant="caption" color="text.secondary">
              Share of {data.activeInstallations} active installations · generated{' '}
              {formatDate(data.generatedAt)}
            </Typography>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Version</TableCell>
                  <TableCell align="right">Installations</TableCell>
                  <TableCell align="right">Share</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.versions.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={3}>No active installations in this window.</TableCell>
                  </TableRow>
                ) : (
                  data.versions.map((row) => (
                    <TableRow key={row.version}>
                      <TableCell>{row.version}</TableCell>
                      <TableCell align="right">{row.installations}</TableCell>
                      <TableCell align="right">{formatBps(row.shareBps)}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            <Typography variant="subtitle1">Platforms</Typography>
            <Typography variant="body2">
              {data.platforms
                .map((row) => `${row.platform}/${row.arch}: ${row.installations}`)
                .join(' · ') || '—'}
            </Typography>
          </Stack>
        )}
      </QueryState>

      <QueryState query={updates}>
        {(data) => (
          <Stack spacing={2}>
            <Typography variant="subtitle1">Update health</Typography>
            <Grid container spacing={2}>
              <Grid size={{ xs: 12, md: 3 }}>
                <Stat
                  label="Success rate"
                  value={formatBps(data.successRateBps)}
                  caption={`${data.succeeded} of ${data.terminalAttempts} finished attempts`}
                />
              </Grid>
              <Grid size={{ xs: 12, md: 3 }}>
                <Stat
                  label="Failure rate"
                  value={formatBps(data.failureRateBps)}
                  caption={`${data.failed} of ${data.terminalAttempts} finished attempts`}
                />
              </Grid>
              <Grid size={{ xs: 12, md: 3 }}>
                <Stat
                  label="Pending"
                  value={data.pendingAttempts}
                  caption={`${data.overduePendingAttempts} silent for more than 24h`}
                />
              </Grid>
            </Grid>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Release</TableCell>
                  <TableCell align="right">Succeeded</TableCell>
                  <TableCell align="right">Failed</TableCell>
                  <TableCell align="right">Pending</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.byRelease.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4}>No update attempts in this window.</TableCell>
                  </TableRow>
                ) : (
                  data.byRelease.map((row) => (
                    <TableRow key={row.releaseId}>
                      <TableCell>{row.version}</TableCell>
                      <TableCell align="right">{row.succeeded}</TableCell>
                      <TableCell align="right">{row.failed}</TableCell>
                      <TableCell align="right">{row.pending}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            {data.topErrors.length > 0 && (
              <Typography variant="body2">
                Top errors:{' '}
                {data.topErrors.map((row) => `${row.errorCode} (${row.attempts})`).join(', ')}
              </Typography>
            )}
          </Stack>
        )}
      </QueryState>
    </Stack>
  );
}

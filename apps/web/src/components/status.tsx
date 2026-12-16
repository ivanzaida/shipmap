import { Alert, Box, Button, CircularProgress, Stack, Typography } from '@mui/material';
import type { UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { isForbidden } from '../api/client';

/** Renders loading, error, permission-denied and empty states uniformly. */
export function QueryState<T>({
  query,
  empty,
  children,
}: {
  query: UseQueryResult<T>;
  empty?: (data: T) => boolean;
  children: (data: T) => ReactNode;
}) {
  if (query.isPending) {
    return (
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', py: 2 }}>
        <CircularProgress size={18} />
        <Typography>Loading…</Typography>
      </Stack>
    );
  }
  if (query.isError) {
    return isForbidden(query.error) ? (
      <Alert severity="warning">You do not have permission to view this.</Alert>
    ) : (
      <Alert
        severity="error"
        action={
          <Button color="inherit" size="small" onClick={() => void query.refetch()}>
            Retry
          </Button>
        }
      >
        {query.error.message}
      </Alert>
    );
  }
  if (empty?.(query.data)) {
    return (
      <Box sx={{ py: 2 }}>
        <Typography color="text.secondary">Nothing here yet.</Typography>
      </Box>
    );
  }
  return <>{children(query.data)}</>;
}

export const formatDate = (value: string | null): string =>
  value ? new Date(value).toLocaleString() : '—';

export const formatBps = (value: number | null): string =>
  value === null ? '—' : `${(value / 100).toFixed(value % 100 === 0 ? 0 : 1)}%`;

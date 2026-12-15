import {
  Alert,
  AppBar,
  Box,
  Chip,
  CircularProgress,
  Container,
  Paper,
  Stack,
  Toolbar,
  Typography,
} from '@mui/material';
import { useQuery } from '@tanstack/react-query';
import { fetchReadiness } from './api/health';

export function App() {
  const readiness = useQuery({
    queryKey: ['readiness'],
    queryFn: ({ signal }) => fetchReadiness(signal),
    refetchInterval: 15_000,
    retry: false,
  });

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'grey.50' }}>
      <AppBar position="static" elevation={0}>
        <Toolbar>
          <Typography variant="h6" component="h1" sx={{ flexGrow: 1 }}>
            Shipmap
          </Typography>
          <Typography variant="body2">Ship, track and control your releases.</Typography>
        </Toolbar>
      </AppBar>
      <Container maxWidth="md" sx={{ py: 4 }}>
        <Paper variant="outlined" sx={{ p: 3 }}>
          <Stack spacing={2}>
            <Typography variant="h5" component="h2">
              API readiness
            </Typography>
            {readiness.isPending ? (
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <CircularProgress size={18} />
                <Typography>Checking API...</Typography>
              </Stack>
            ) : readiness.isError ? (
              <Alert severity="error">API is unreachable: {readiness.error.message}</Alert>
            ) : (
              <Stack spacing={1}>
                <Chip
                  label={readiness.data.status === 'ok' ? 'Ready' : 'Not ready'}
                  color={readiness.data.status === 'ok' ? 'success' : 'error'}
                  sx={{ alignSelf: 'flex-start' }}
                />
                <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
                  {Object.entries(readiness.data.checks).map(([name, status]) => (
                    <Chip
                      key={name}
                      label={`${name}: ${status}`}
                      color={status === 'ok' ? 'success' : 'error'}
                      variant="outlined"
                      size="small"
                    />
                  ))}
                </Stack>
              </Stack>
            )}
          </Stack>
        </Paper>
      </Container>
    </Box>
  );
}

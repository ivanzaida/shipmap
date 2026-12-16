import {
  Button,
  MenuItem,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { ChannelReleaseSchema, ReleaseSchema, RolloutSchema, pageSchema } from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { api } from '../api/client';
import { MutationError, useApiMutation } from '../components/mutation';

const ReleasePage = pageSchema(ReleaseSchema);
const ChannelReleaseList = z.array(ChannelReleaseSchema);

/** The handover's example policy as a starting point. */
const EXAMPLE_POLICY = JSON.stringify(
  {
    stages: [
      { targetBps: 500, minimumDurationSeconds: 7200 },
      { targetBps: 1500, minimumDurationSeconds: 14400 },
      { targetBps: 3000, minimumDurationSeconds: 21600 },
      { targetBps: 5000, minimumDurationSeconds: 43200 },
      { targetBps: 10000, minimumDurationSeconds: 0 },
    ],
    healthGates: {
      windowSeconds: 7200,
      minimumCompletedAttempts: 100,
      maxFailureRateBps: 500,
      onInsufficientData: 'hold',
      onThresholdExceeded: 'pause',
    },
  },
  null,
  2,
);

export function StartRolloutForm({ appId, channelId }: { appId: string; channelId: string }) {
  const releases = useQuery({
    queryKey: ['releases', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/releases?limit=100`, ReleasePage, signal),
  });
  const channelReleases = useQuery({
    queryKey: ['channel-releases', channelId],
    queryFn: ({ signal }) =>
      api.get(`/v1/channels/${channelId}/releases`, ChannelReleaseList, signal),
  });
  const [releaseId, setReleaseId] = useState('');
  const [mode, setMode] = useState<'manual' | 'automatic'>('automatic');
  const [percent, setPercent] = useState('10');
  const [policy, setPolicy] = useState(EXAMPLE_POLICY);
  const [startsAt, setStartsAt] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const start = useApiMutation(
    (body: object) => api.post(`/v1/channels/${channelId}/rollouts`, body, RolloutSchema),
    [
      ['distribution', channelId],
      ['channel-releases', channelId],
    ],
    () => {
      setReleaseId('');
      setStartsAt('');
    },
  );

  function submit() {
    setLocalError(null);
    if (mode === 'manual') {
      start.mutate({ releaseId, percentageBps: Math.round(Number(percent) * 100) });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(policy);
    } catch {
      setLocalError('The policy is not valid JSON.');
      return;
    }
    start.mutate({
      releaseId,
      policy: parsed,
      ...(startsAt ? { startsAt: new Date(startsAt).toISOString() } : {}),
    });
  }

  // Withdrawal from a channel is permanent; the server rejects such a start.
  const withdrawn = new Set(
    channelReleases.data
      ?.filter((entry) => entry.withdrawnAt !== null)
      .map((entry) => entry.releaseId) ?? [],
  );
  const published =
    releases.data?.items.filter(
      (release) => release.status === 'published' && !withdrawn.has(release.id),
    ) ?? [];
  return (
    <Stack spacing={1.5}>
      <Typography variant="subtitle2">Start a rollout</Typography>
      <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap' }} useFlexGap>
        <TextField
          select
          size="small"
          label="Release"
          value={releaseId}
          onChange={(event) => setReleaseId(event.target.value)}
          sx={{ minWidth: 180 }}
        >
          {published.map((release) => (
            <MenuItem key={release.id} value={release.id}>
              {release.version}
            </MenuItem>
          ))}
        </TextField>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={mode}
          onChange={(_event, value: 'manual' | 'automatic' | null) => value && setMode(value)}
        >
          <ToggleButton value="automatic">Staged policy</ToggleButton>
          <ToggleButton value="manual">Fixed percentage</ToggleButton>
        </ToggleButtonGroup>
        {mode === 'manual' ? (
          <TextField
            size="small"
            label="Eligible %"
            type="number"
            value={percent}
            onChange={(event) => setPercent(event.target.value)}
            sx={{ width: 120 }}
          />
        ) : (
          <TextField
            size="small"
            label="Start at (optional)"
            type="datetime-local"
            value={startsAt}
            onChange={(event) => setStartsAt(event.target.value)}
            slotProps={{ inputLabel: { shrink: true } }}
          />
        )}
      </Stack>
      {mode === 'automatic' && (
        <TextField
          multiline
          minRows={6}
          label="Policy (stages in basis points, durations in seconds)"
          value={policy}
          onChange={(event) => setPolicy(event.target.value)}
          slotProps={{ input: { sx: { fontFamily: 'monospace', fontSize: 13 } } }}
        />
      )}
      <Button
        variant="contained"
        sx={{ alignSelf: 'flex-start' }}
        disabled={!releaseId || start.isPending}
        onClick={submit}
      >
        Start rollout
      </Button>
      {localError && <Typography color="error">{localError}</Typography>}
      <MutationError error={start.error} />
    </Stack>
  );
}

import {
  Alert,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  LinearProgress,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { RolloutDecisionSchema, RolloutSchema, pageSchema, type Rollout } from '@shipmap/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api/client';
import { QueryState, formatBps, formatDate } from '../components/status';

const DecisionPage = pageSchema(RolloutDecisionSchema);

function formatDuration(seconds: number): string {
  if (seconds < 60) {
    return `${seconds} s`;
  }
  if (seconds < 3600) {
    return `${Math.round(seconds / 60)} min`;
  }
  const hours = seconds / 3600;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;
}
type Action = 'pause' | 'resume' | 'cancel';

const CONFIRM: Record<Action, { title: string; text: string }> = {
  pause: {
    title: 'Pause rollout?',
    text: 'Expansion stops. Installations already eligible keep receiving the update.',
  },
  resume: {
    title: 'Resume rollout?',
    text: 'Expansion continues; the current stage restarts its minimum duration.',
  },
  cancel: {
    title: 'Cancel rollout?',
    text: 'No new installations will be offered this release in this channel. This cannot be undone.',
  },
};

/** Stage timeline, scheduler decisions, health alerts and rollout controls. */
export function RolloutPanel({ rollout, canPublish }: { rollout: Rollout; canPublish: boolean }) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<Action | null>(null);
  const [advanceTo, setAdvanceTo] = useState('');
  const [advanceReason, setAdvanceReason] = useState('');
  const decisions = useQuery({
    queryKey: ['rollout-decisions', rollout.id],
    refetchInterval: 15_000,
    queryFn: ({ signal }) =>
      api.get(`/v1/rollouts/${rollout.id}/decisions?limit=10`, DecisionPage, signal),
  });
  const mutation = useMutation({
    mutationFn: (action: Action) =>
      api.post(`/v1/rollouts/${rollout.id}/${action}`, {}, RolloutSchema),
    onSettled: () => {
      setConfirm(null);
      void queryClient.invalidateQueries({ queryKey: ['distribution'] });
      void queryClient.invalidateQueries({ queryKey: ['rollout-decisions', rollout.id] });
    },
  });

  const advance = useMutation({
    mutationFn: () =>
      api.post(
        `/v1/rollouts/${rollout.id}/advance`,
        {
          percentageBps: Math.round(Number(advanceTo) * 100),
          ...(advanceReason.trim() ? { reason: advanceReason.trim() } : {}),
        },
        RolloutSchema,
      ),
    onSuccess: () => {
      setAdvanceTo('');
      setAdvanceReason('');
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['distribution'] });
      void queryClient.invalidateQueries({ queryKey: ['rollout-decisions', rollout.id] });
    },
  });
  const laterStages =
    rollout.policy?.stages.filter(
      (stage, index) => rollout.currentStage !== null && index > rollout.currentStage,
    ) ?? [];

  const latest = decisions.data?.items[0];
  const gatePaused =
    rollout.status === 'paused' &&
    latest?.decision === 'paused' &&
    latest.actorType === 'scheduler';
  const held = rollout.status === 'running' && rollout.lastDecision?.startsWith('held:');

  return (
    <Stack spacing={1.5}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }} useFlexGap>
        <Typography variant="body2">
          Rollout of {rollout.version}: <strong>{rollout.status}</strong> ·{' '}
          {formatBps(rollout.percentageBps)} of installations eligible
        </Typography>
        <Chip size="small" variant="outlined" label={rollout.policy ? 'automatic' : 'manual'} />
      </Stack>

      {gatePaused && (
        <Alert severity="error">
          Paused by a health gate ({latest.reason ?? 'threshold exceeded'}):{' '}
          {Object.entries(latest.details)
            .map(([key, value]) => `${key} ${String(value)}`)
            .join(', ')}
          . Investigate, then resume or cancel.
        </Alert>
      )}
      {held && (
        <Alert severity="warning">
          Holding at this stage: {rollout.lastDecision?.replace('held:', '').replaceAll('_', ' ')}.
          The rollout advances only when the health gate has enough fresh data.
        </Alert>
      )}
      {rollout.status === 'scheduled' && (
        <Alert severity="info">Scheduled to start {formatDate(rollout.startsAt)}.</Alert>
      )}

      <LinearProgress
        variant="determinate"
        value={rollout.percentageBps / 100}
        color={rollout.status === 'paused' ? 'warning' : 'primary'}
        aria-label="Rollout eligibility"
      />
      {rollout.policy && (
        <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
          {rollout.policy.stages.map((stage, index) => {
            const current = index === rollout.currentStage;
            const done = rollout.currentStage !== null && index < rollout.currentStage;
            return (
              <Chip
                key={stage.targetBps}
                size="small"
                color={current ? 'primary' : done ? 'success' : 'default'}
                variant={current ? 'filled' : 'outlined'}
                label={`${index + 1}. ${formatBps(stage.targetBps)} · ≥ ${formatDuration(stage.minimumDurationSeconds)}`}
              />
            );
          })}
        </Stack>
      )}
      <Typography variant="caption" color="text.secondary">
        Stage entered {formatDate(rollout.stageEnteredAt)} · next evaluation{' '}
        {formatDate(rollout.nextEvaluationAt)}
        {rollout.policy?.healthGates
          ? ` · gate: ≥ ${rollout.policy.healthGates.minimumCompletedAttempts} finished attempts, failure ≤ ${formatBps(rollout.policy.healthGates.maxFailureRateBps)}`
          : ''}
        . Eligibility is not adoption: see Overview for installed versions.
      </Typography>

      {canPublish && rollout.status === 'running' && (
        <Stack
          direction="row"
          spacing={1}
          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
          useFlexGap
        >
          {rollout.policy ? (
            <TextField
              select
              size="small"
              label="Advance to stage"
              value={advanceTo}
              onChange={(event) => setAdvanceTo(event.target.value)}
              sx={{ minWidth: 170 }}
            >
              {laterStages.map((stage) => (
                <MenuItem key={stage.targetBps} value={String(stage.targetBps / 100)}>
                  {formatBps(stage.targetBps)}
                </MenuItem>
              ))}
            </TextField>
          ) : (
            <TextField
              size="small"
              type="number"
              label="Advance to %"
              value={advanceTo}
              onChange={(event) => setAdvanceTo(event.target.value)}
              sx={{ width: 140 }}
            />
          )}
          <TextField
            size="small"
            label={
              rollout.policy ? 'Reason (required: bypasses health gates)' : 'Reason (optional)'
            }
            value={advanceReason}
            onChange={(event) => setAdvanceReason(event.target.value)}
            sx={{ minWidth: 300 }}
          />
          <Button
            size="small"
            variant="outlined"
            disabled={
              !advanceTo || (rollout.policy !== null && !advanceReason.trim()) || advance.isPending
            }
            onClick={() => advance.mutate()}
          >
            Advance
          </Button>
        </Stack>
      )}
      {advance.isError && <Alert severity="error">{advance.error.message}</Alert>}

      <Stack direction="row" spacing={1}>
        {canPublish && rollout.status === 'running' && (
          <Button size="small" variant="outlined" onClick={() => setConfirm('pause')}>
            Pause
          </Button>
        )}
        {canPublish && rollout.status === 'paused' && (
          <Button size="small" variant="outlined" onClick={() => setConfirm('resume')}>
            Resume
          </Button>
        )}
        {canPublish && (
          <Button size="small" color="error" onClick={() => setConfirm('cancel')}>
            Cancel rollout
          </Button>
        )}
      </Stack>
      {mutation.isError && <Alert severity="error">{mutation.error.message}</Alert>}

      <Typography variant="subtitle2">Decision history</Typography>
      <QueryState query={decisions} empty={(page) => page.items.length === 0}>
        {(page) => (
          <Stack spacing={0.5}>
            {page.items.map((decision) => (
              <Typography key={decision.id} variant="body2">
                {formatDate(decision.decidedAt)} · {decision.actorType} · {decision.decision}
                {decision.reason ? ` (${decision.reason})` : ''} · {formatBps(decision.fromBps)} →{' '}
                {formatBps(decision.toBps)}
              </Typography>
            ))}
          </Stack>
        )}
      </QueryState>

      <Dialog open={confirm !== null} onClose={() => setConfirm(null)}>
        {confirm && (
          <>
            <DialogTitle>{CONFIRM[confirm].title}</DialogTitle>
            <DialogContent>
              <DialogContentText>{CONFIRM[confirm].text}</DialogContentText>
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setConfirm(null)}>Keep as is</Button>
              <Button
                color={confirm === 'cancel' ? 'error' : 'primary'}
                variant="contained"
                disabled={mutation.isPending}
                onClick={() => mutation.mutate(confirm)}
              >
                {confirm === 'cancel' ? 'Cancel rollout' : confirm === 'pause' ? 'Pause' : 'Resume'}
              </Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </Stack>
  );
}

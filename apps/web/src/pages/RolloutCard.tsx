import {
  Alert,
  AlertTitle,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  Link,
  MenuItem,
  Skeleton,
  Stack,
  Typography,
} from '@mui/material';
import {
  RolloutPolicySchema,
  RolloutSchema,
  UpdateMetricsSchema,
  type Rollout,
  type RolloutDecision,
} from '@shipmap/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pause, Pencil, Play, SkipForward } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api/client';
import { formatBps } from '../components/status';
import { Field, Mono, Panel, StatusBadge, type Tone } from '../components/ui';
import { tokens } from '../theme';
import { EditRolloutDialog, canEditPolicy, policyChanges } from './EditRolloutDialog';
import { formatHours } from './StartRolloutDialog';

export const ROLLOUT_TONE: Record<Rollout['status'], Tone> = {
  scheduled: 'neutral',
  running: 'accent',
  paused: 'warning',
  completed: 'success',
  cancelled: 'neutral',
  revoked: 'danger',
};

export const time = (value: string | null): string =>
  value
    ? new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : '—';

export const moment = (value: string | null): string =>
  value
    ? new Date(value).toLocaleString(undefined, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—';

const pct = (bps: number) => `${bps / 100}%`;

/** The most recent gate decision taken on the current stage, if any. */
export function latestGateDecision(
  rollout: Rollout,
  decisions: RolloutDecision[],
): RolloutDecision | null {
  const latest = decisions[0];
  if (!latest || !rollout.stageEnteredAt) return null;
  if (new Date(latest.decidedAt) < new Date(rollout.stageEnteredAt)) return null;
  return latest.actorType === 'scheduler' &&
    (latest.decision === 'held' || latest.decision === 'paused')
    ? latest
    : null;
}

const num = (value: unknown): number | null => (typeof value === 'number' ? value : null);

type Action = 'pause' | 'resume' | 'cancel';

function GateMetric({ value, unit, note }: { value: string; unit: string; note: string }) {
  return (
    <Stack spacing={0.5} sx={{ flex: 1 }}>
      <Stack direction="row" spacing={0.75} sx={{ alignItems: 'baseline' }}>
        <Mono size={22} weight={500}>
          {value}
        </Mono>
        <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>{unit}</Typography>
      </Stack>
      <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>{note}</Typography>
    </Stack>
  );
}

/** Active rollout: eligibility, stages, health gate and controls. */
export function RolloutCard({
  rollout,
  channelName,
  decisions,
  canPublish,
  startedBy,
  onViewHealth,
  onRevoke,
}: {
  rollout: Rollout;
  channelName: string;
  decisions: RolloutDecision[];
  canPublish: boolean;
  startedBy: string | null;
  onViewHealth: () => void;
  onRevoke: () => void;
}) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState<Action | null>(null);
  const [advancing, setAdvancing] = useState(false);
  const [editing, setEditing] = useState(false);
  const pending = useQuery({
    queryKey: ['metrics-updates', rollout.applicationId, 'rollout', rollout.id],
    refetchInterval: 15_000,
    retry: false,
    queryFn: ({ signal }) =>
      api.get(
        `/v1/applications/${rollout.applicationId}/metrics/updates?windowDays=7&rolloutId=${rollout.id}`,
        UpdateMetricsSchema,
        signal,
      ),
  });
  const action = useMutation({
    mutationFn: (kind: Action) => api.post(`/v1/rollouts/${rollout.id}/${kind}`, {}, RolloutSchema),
    onSuccess: () => setConfirm(null),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['distribution'] });
      void queryClient.invalidateQueries({ queryKey: ['rollout-decisions', rollout.id] });
    },
  });

  const policy = rollout.policy;
  const stages = policy?.stages ?? [];
  const stageIndex = rollout.currentStage;
  const stage = stageIndex !== null ? stages[stageIndex] : undefined;
  const gate = latestGateDecision(rollout, decisions);
  const gatePaused = rollout.status === 'paused' && gate?.decision === 'paused';
  const started = decisions.find((decision) => decision.decision === 'started');
  const dwellEnds =
    rollout.stageEnteredAt && stage
      ? new Date(new Date(rollout.stageEnteredAt).getTime() + stage.minimumDurationSeconds * 1000)
      : null;

  const stageLine =
    rollout.status === 'scheduled'
      ? `Starts ${moment(rollout.startsAt)}${stages[0] ? ` · first stage ${pct(stages[0].targetBps)}` : ''}`
      : !policy
        ? 'Fixed percentage · stays here until someone advances it'
        : stageIndex === null
          ? ''
          : rollout.status === 'paused'
            ? `Stage ${stageIndex + 1} of ${stages.length} · ${gatePaused ? 'paused by the health gate' : 'paused'} at ${time(rollout.pausedAt)} · waiting for a decision`
            : [
                `Stage ${stageIndex + 1} of ${stages.length}`,
                `entered ${time(rollout.stageEnteredAt)}`,
                stage && dwellEnds
                  ? `minimum ${formatHours(stage.minimumDurationSeconds)} ${dwellEnds.getTime() <= Date.now() ? 'met' : 'ends'} at ${time(dwellEnds.toISOString())}`
                  : null,
                rollout.nextEvaluationAt ? `next check ${time(rollout.nextEvaluationAt)}` : null,
              ]
                .filter(Boolean)
                .join(' · ');

  const gates = policy?.healthGates;
  const terminal = num(gate?.details.terminalAttempts);
  const failed = num(gate?.details.failedAttempts);
  const failureBps = num(gate?.details.failureRateBps);
  const gateBadge: { tone: Tone; label: string } | null = !gates
    ? null
    : gatePaused
      ? { tone: 'danger', label: 'paused · failure rate above the limit' }
      : gate?.decision === 'held'
        ? {
            tone: 'warning',
            label:
              gate.reason === 'insufficient_data'
                ? 'holding · not enough data yet'
                : gate.reason === 'stale_data'
                  ? 'holding · no fresh reports'
                  : 'holding · too many silent attempts',
          }
        : rollout.status === 'running'
          ? { tone: 'neutral', label: 'waiting for the minimum time' }
          : null;

  return (
    <Stack spacing={1.5}>
      {gatePaused && (
        <Alert severity="error" icon={false} sx={{ border: `1px solid ${tokens.danger}` }}>
          <AlertTitle sx={{ fontSize: 13, fontWeight: 600 }}>
            Paused by the health gate — decide what happens next
          </AlertTitle>
          Pausing stops expansion only: installations already eligible can still get{' '}
          {rollout.version}. Resume restarts this stage's
          {stage ? ` ${formatHours(stage.minimumDurationSeconds)}` : ''} minimum. Cancel stops
          offering it in {channelName}; if {rollout.version} is broken, revoke it on Releases so
          installations running it are told to move off.{' '}
          {canPublish && (
            <Link component="button" onClick={onRevoke} sx={{ fontSize: 12, fontWeight: 600 }}>
              Revoke {rollout.version}…
            </Link>
          )}
        </Alert>
      )}
      <Panel>
        <Stack
          direction="row"
          sx={{
            px: 3.5,
            pt: 3,
            pb: 3,
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexWrap: 'wrap',
            gap: 2,
          }}
        >
          <Stack spacing={1}>
            <Stack direction="row" spacing={1.25} sx={{ alignItems: 'center' }}>
              <Typography sx={{ fontSize: 20, fontWeight: 600, whiteSpace: 'nowrap' }}>
                Rollout of {rollout.version}
              </Typography>
              <StatusBadge tone={ROLLOUT_TONE[rollout.status]} label={rollout.status} />
            </Stack>
            <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
              {policy ? 'Staged policy' : 'Fixed percentage'}
              {started &&
                ` · started by ${startedBy ?? started.actorType.replace('_', ' ')} on ${moment(started.decidedAt)}`}
              {' · '}
              <Link
                component="button"
                onClick={onViewHealth}
                sx={{ fontSize: 12, verticalAlign: 'baseline' }}
              >
                Update health
              </Link>
            </Typography>
          </Stack>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            {canPublish && canEditPolicy(rollout) && (
              <Button variant="outlined" startIcon={<Pencil />} onClick={() => setEditing(true)}>
                Edit policy
              </Button>
            )}
            {canPublish && rollout.status === 'running' && (
              <>
                <Button
                  variant="outlined"
                  startIcon={<SkipForward />}
                  onClick={() => setAdvancing(true)}
                >
                  {policy ? 'Advance stage' : 'Advance'}
                </Button>
                <Button
                  variant="outlined"
                  startIcon={<Pause />}
                  onClick={() => setConfirm('pause')}
                >
                  Pause
                </Button>
              </>
            )}
            {canPublish && rollout.status === 'paused' && (
              <Button variant="outlined" startIcon={<Play />} onClick={() => setConfirm('resume')}>
                Resume
              </Button>
            )}
            {canPublish && (
              <Button sx={{ color: tokens.danger }} onClick={() => setConfirm('cancel')}>
                Cancel rollout
              </Button>
            )}
          </Stack>
        </Stack>

        {rollout.status === 'scheduled' ? (
          <Typography sx={{ px: 3.5, pt: 2, pb: 3, color: tokens.textSecondary }}>
            {stageLine}. The rollout holds the channel but offers nothing until then; it can still
            be cancelled.
          </Typography>
        ) : (
          <Stack
            direction="row"
            spacing={2.5}
            sx={{ px: 3.5, pt: 0.5, pb: 3, alignItems: 'flex-end' }}
          >
            <Typography sx={{ fontSize: 64, fontWeight: 600, lineHeight: 0.9 }}>
              {formatBps(rollout.percentageBps)}
            </Typography>
            <Stack spacing={0.5} sx={{ pb: 0.75 }}>
              <Typography sx={{ fontSize: 14, color: tokens.textSecondary }}>
                {rollout.status === 'paused'
                  ? `of installations stay eligible · expansion paused`
                  : `of installations are eligible for ${rollout.version}`}
              </Typography>
              <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>{stageLine}</Typography>
            </Stack>
          </Stack>
        )}

        {policy && (
          <Stack direction="row" spacing={0.5} sx={{ px: 3.5, pb: 3.5 }}>
            {stages.map((item, index) => {
              const reached =
                stageIndex !== null && index <= stageIndex && rollout.status !== 'scheduled';
              const current = index === stageIndex;
              const last = index === stages.length - 1;
              return (
                <Stack key={item.targetBps} spacing={1} sx={{ flex: 1 }}>
                  <Box
                    sx={{
                      height: 6,
                      bgcolor: reached
                        ? rollout.status === 'paused' && current
                          ? tokens.warning
                          : tokens.accent
                        : tokens.surfaceSunken,
                    }}
                  />
                  <Stack direction="row" spacing={0.75} sx={{ alignItems: 'baseline' }}>
                    <Mono
                      color={reached ? tokens.ink : tokens.textTertiary}
                      weight={current ? 600 : 400}
                    >
                      {pct(item.targetBps)}
                    </Mono>
                    <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
                      {last ? 'complete' : `≥ ${formatHours(item.minimumDurationSeconds)}`}
                    </Typography>
                  </Stack>
                </Stack>
              );
            })}
          </Stack>
        )}

        {gates && rollout.status !== 'scheduled' && (
          <Stack
            spacing={2}
            sx={{
              px: 3.5,
              pt: 2.5,
              pb: 3,
              bgcolor: tokens.surfaceHeader,
              borderTop: `1px solid ${tokens.border}`,
            }}
          >
            <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.textSecondary }}>
                Health gate · this stage only
              </Typography>
              {gateBadge && <StatusBadge tone={gateBadge.tone} label={gateBadge.label} />}
            </Stack>
            <Stack direction="row" spacing={5}>
              <GateMetric
                value={terminal === null ? '—' : String(terminal)}
                unit={`/ ${gates.minimumCompletedAttempts} needed`}
                note="Installs that reached a final outcome"
              />
              <GateMetric
                value={failureBps === null ? '—' : formatBps(failureBps)}
                unit={`limit ${formatBps(gates.maxFailureRateBps)}`}
                note={
                  failed !== null && terminal !== null
                    ? `${failed} failed of ${terminal} finished`
                    : 'Measured when the stage is checked'
                }
              />
              {pending.isPending ? (
                <Skeleton width={120} />
              ) : (
                <GateMetric
                  value={pending.data ? String(pending.data.pendingAttempts) : '—'}
                  unit="attempts"
                  note="Started, no outcome reported yet"
                />
              )}
            </Stack>
            <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
              {gatePaused
                ? `The minimum was met and the failure rate passed the ${formatBps(gates.maxFailureRateBps)} limit, so the scheduler paused instead of advancing. The ${formatBps(rollout.percentageBps)} already eligible can still be offered ${rollout.version} until you cancel or revoke.`
                : `Low traffic never advances a rollout on its own. The stage advances when at least ${gates.minimumCompletedAttempts} attempts have finished with a failure rate at or below ${formatBps(gates.maxFailureRateBps)}; above the limit the rollout pauses for a decision.`}
              {gate === null && rollout.status === 'running' && dwellEnds
                ? ` The first check of this stage is at ${time(dwellEnds.toISOString())}.`
                : ''}
            </Typography>
          </Stack>
        )}
        {action.isError && (
          <Alert severity="error" sx={{ mx: 3.5, mb: 2 }}>
            {action.error.message}
          </Alert>
        )}
      </Panel>

      {advancing && <AdvanceDialog rollout={rollout} onClose={() => setAdvancing(false)} />}
      {editing && (
        <EditRolloutDialog
          rollout={rollout}
          channelName={channelName}
          startedBy={startedBy}
          onClose={() => setEditing(false)}
        />
      )}
      <Dialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        maxWidth={false}
        slotProps={{ paper: { sx: { width: 460 } } }}
      >
        {confirm && (
          <>
            <Typography sx={{ px: 3.5, pt: 3, pb: 1, fontSize: 18, fontWeight: 600 }}>
              {confirm === 'cancel'
                ? `Cancel the rollout of ${rollout.version}?`
                : confirm === 'pause'
                  ? `Pause the rollout of ${rollout.version}?`
                  : `Resume the rollout of ${rollout.version}?`}
            </Typography>
            <DialogContent>
              <Typography sx={{ color: tokens.textSecondary }}>
                {confirm === 'cancel'
                  ? `${channelName} goes back to offering only its baseline. The release stays published and can roll out again later. Installs that already updated keep it.`
                  : confirm === 'pause'
                    ? 'Expansion stops. Installations already eligible can still be offered the release.'
                    : "Expansion continues; the current stage's minimum time starts again."}
              </Typography>
            </DialogContent>
            <DialogActions>
              <Button variant="outlined" onClick={() => setConfirm(null)}>
                Keep as is
              </Button>
              <Button
                variant="contained"
                color={confirm === 'cancel' ? 'error' : 'primary'}
                disabled={action.isPending}
                onClick={() => action.mutate(confirm)}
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

function AdvanceDialog({ rollout, onClose }: { rollout: Rollout; onClose: () => void }) {
  const queryClient = useQueryClient();
  const policy = rollout.policy;
  const later =
    policy?.stages.filter(
      (_stage, index) => rollout.currentStage !== null && index > rollout.currentStage,
    ) ?? [];
  const [target, setTarget] = useState(later[0] ? String(later[0].targetBps) : '');
  const [percent, setPercent] = useState('');
  const [reason, setReason] = useState('');
  const targetBps = policy ? Number(target) : Math.round(Number(percent) * 100);
  const valid =
    Number.isInteger(targetBps) &&
    targetBps > rollout.percentageBps &&
    targetBps <= 10000 &&
    (policy === null || reason.trim() !== '');
  const advance = useMutation({
    mutationFn: () =>
      api.post(
        `/v1/rollouts/${rollout.id}/advance`,
        { percentageBps: targetBps, ...(reason.trim() ? { reason: reason.trim() } : {}) },
        RolloutSchema,
      ),
    onSuccess: onClose,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['distribution'] });
      void queryClient.invalidateQueries({ queryKey: ['rollout-decisions', rollout.id] });
    },
  });
  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 480 } } }}>
      <Stack spacing={0.75} sx={{ px: 3.5, pt: 3, pb: 1 }}>
        <Typography sx={{ fontSize: 18, fontWeight: 600 }}>
          {policy ? 'Advance to a later stage' : `Advance the rollout of ${rollout.version}`}
        </Typography>
        <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
          {policy
            ? 'Advancing jumps to a later stage now. It skips the health gate, so a reason is required and recorded.'
            : 'The share only moves forward; 100% completes the rollout and makes the release the baseline.'}
        </Typography>
      </Stack>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {policy ? (
            <Field select label="Stage" value={target} onChange={(e) => setTarget(e.target.value)}>
              {later.map((stage) => (
                <MenuItem key={stage.targetBps} value={String(stage.targetBps)}>
                  {pct(stage.targetBps)}
                </MenuItem>
              ))}
            </Field>
          ) : (
            <Field
              label={`Eligible share (%) · now ${pct(rollout.percentageBps)}`}
              type="number"
              value={percent}
              onChange={(e) => setPercent(e.target.value)}
              slotProps={{ htmlInput: { step: 'any', min: 0, max: 100 } }}
            />
          )}
          <Field
            label={policy ? 'Reason · bypasses the health gate' : 'Reason (optional)'}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            slotProps={{ htmlInput: { maxLength: 500 } }}
          />
          {advance.isError && <Alert severity="error">{advance.error.message}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          startIcon={<SkipForward />}
          disabled={!valid || advance.isPending}
          onClick={() => advance.mutate()}
        >
          Advance
        </Button>
      </DialogActions>
    </Dialog>
  );
}

const DECISION_COLOR: Record<RolloutDecision['decision'], string> = {
  started: tokens.ink,
  stage_advanced: tokens.accent,
  manual_advance: tokens.accent,
  completed: tokens.success,
  held: tokens.warning,
  paused: tokens.danger,
  resumed: tokens.accent,
  cancelled: tokens.textSecondary,
  revoked: tokens.danger,
  edited: tokens.ink,
};

const DECISION_LABEL: Record<RolloutDecision['decision'], string> = {
  started: 'started',
  stage_advanced: 'advanced',
  manual_advance: 'advanced manually',
  completed: 'completed',
  held: 'held',
  paused: 'paused',
  resumed: 'resumed',
  cancelled: 'cancelled',
  revoked: 'revoked',
  edited: 'plan edited',
};

/** Human-readable detail line for a decision. */
function detailOf(decision: RolloutDecision, stageCount: number | null): string {
  const d = decision.details;
  const terminal = num(d.terminalAttempts);
  const minimum = num(d.minimumCompletedAttempts);
  const failure = num(d.failureRateBps);
  const limit = num(d.maxFailureRateBps);
  const failed = num(d.failedAttempts);
  if (decision.decision === 'held' && terminal !== null && minimum !== null) {
    return `Insufficient data: ${terminal} / ${minimum} finished`;
  }
  if (decision.decision === 'paused' && failure !== null && limit !== null) {
    return `Failure rate ${formatBps(failure)} (${failed ?? '?'} / ${terminal ?? '?'}) above the ${formatBps(limit)} limit`;
  }
  if (decision.decision === 'started' && stageCount !== null) {
    return `Staged policy, ${stageCount} stages`;
  }
  if (decision.decision === 'edited') {
    const policyOf = (value: unknown) =>
      RolloutPolicySchema.safeParse(
        typeof value === 'object' && value !== null && 'policy' in value ? value.policy : null,
      ).data;
    const before = policyOf(d.before);
    const after = policyOf(d.after);
    const changes = before && after ? policyChanges(before, after) : [];
    const summary = changes.length > 0 ? `${changes.join(', ')}.` : 'Plan changed.';
    const capitalized = summary.charAt(0).toUpperCase() + summary.slice(1);
    return decision.reason ? `${capitalized} ${decision.reason}` : capitalized;
  }
  return decision.reason?.replaceAll('_', ' ') ?? '';
}

export function DecisionHistory({
  version,
  decisions,
  loading,
  stageCount,
  actorName,
}: {
  version: string | null;
  decisions: RolloutDecision[];
  loading: boolean;
  stageCount: number | null;
  actorName: (decision: RolloutDecision) => string;
}) {
  return (
    <Stack spacing={2} sx={{ width: { lg: 340 }, flexShrink: 0 }}>
      <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <Typography sx={{ fontSize: 14, fontWeight: 600 }}>Decision history</Typography>
        {version && (
          <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
            Rollout of {version}
          </Typography>
        )}
      </Stack>
      <Panel>
        {loading ? (
          <Box sx={{ p: 2 }}>
            <Skeleton />
            <Skeleton />
          </Box>
        ) : decisions.length === 0 ? (
          <Typography sx={{ p: 2, color: tokens.textSecondary }}>
            {version ? 'No decisions yet.' : 'No rollout in progress.'}
          </Typography>
        ) : (
          decisions.map((decision, index) => (
            <Stack
              key={decision.id}
              direction="row"
              spacing={1.5}
              sx={{
                px: 2,
                py: 1.75,
                borderBottom: index === decisions.length - 1 ? 0 : `1px solid ${tokens.border}`,
              }}
            >
              <Box sx={{ pt: '5px' }}>
                <Box
                  sx={{
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    bgcolor: DECISION_COLOR[decision.decision],
                  }}
                />
              </Box>
              <Stack spacing={0.5} sx={{ flexGrow: 1, minWidth: 0 }}>
                <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
                  <Typography sx={{ fontWeight: 600, color: DECISION_COLOR[decision.decision] }}>
                    {DECISION_LABEL[decision.decision]}
                  </Typography>
                  <Mono color={tokens.textSecondary}>
                    {decision.decision === 'paused'
                      ? `${pct(decision.toBps)} · paused`
                      : `${pct(decision.fromBps)} → ${pct(decision.toBps)}`}
                  </Mono>
                </Stack>
                {detailOf(decision, stageCount) && (
                  <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                    {detailOf(decision, stageCount)}
                  </Typography>
                )}
                <Mono size={11} color={tokens.textTertiary}>
                  {moment(decision.decidedAt)} · {actorName(decision)}
                </Mono>
              </Stack>
            </Stack>
          ))
        )}
      </Panel>
      <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
        Eligibility is not adoption: see Overview for the versions installations actually run.
      </Typography>
    </Stack>
  );
}

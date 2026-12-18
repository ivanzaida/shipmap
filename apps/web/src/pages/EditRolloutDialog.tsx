import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  IconButton,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import {
  EditRolloutPolicyRequestSchema,
  RolloutSchema,
  type Rollout,
  type RolloutPolicyInput,
} from '@shipmap/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Lock, Plus, TriangleAlert, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { z } from 'zod';
import { ApiRequestError, api } from '../api/client';
import { MutationError, useApiMutation } from '../components/mutation';
import { formatBps } from '../components/status';
import { useToast } from '../components/toast';
import { Eyebrow, Field, Mono } from '../components/ui';
import { tokens } from '../theme';
import { formatHours, stageProblem } from './StartRolloutDialog';

type Stage = RolloutPolicyInput['stages'][number];
interface Draft {
  percent: string;
  hours: string;
}

const toDraft = (stage: Stage): Draft => ({
  percent: String(stage.targetBps / 100),
  hours: String(stage.minimumDurationSeconds / 3600),
});
const fromDraft = (draft: Draft): Stage => ({
  targetBps: Math.round(Number(draft.percent) * 100),
  minimumDurationSeconds: Math.round(Number(draft.hours) * 3600),
});

/** Problems the API reports per field (ADR 0020). */
const FieldProblems = z.array(z.object({ path: z.string(), message: z.string() }));

const compactInput = {
  '& .MuiOutlinedInput-input': { py: '4px', px: 1, fontFamily: tokens.fontData, fontSize: 12 },
} as const;

/** Whether a staged rollout can still change its plan. */
export const canEditPolicy = (rollout: Rollout) =>
  rollout.policy !== null && ['scheduled', 'running', 'paused'].includes(rollout.status);

const time = (value: string | null) =>
  value
    ? new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : '';

/** "stage 2 at least 2 h (was 4 h), failure limit 3.0% (was 5.0%)". */
export function policyChanges(before: RolloutPolicyInput, after: RolloutPolicyInput): string[] {
  const changes: string[] = [];
  const count = Math.max(before.stages.length, after.stages.length);
  for (let index = 0; index < count; index += 1) {
    const was = before.stages[index];
    const now = after.stages[index];
    const label = `stage ${index + 1}`;
    if (!was && now) {
      changes.push(`${label} added at ${formatBps(now.targetBps)}`);
    } else if (was && !now) {
      changes.push(`${label} removed`);
    } else if (was && now) {
      if (was.targetBps !== now.targetBps) {
        changes.push(`${label} ${formatBps(now.targetBps)} (was ${formatBps(was.targetBps)})`);
      }
      if (was.minimumDurationSeconds !== now.minimumDurationSeconds && index < count - 1) {
        changes.push(
          `${label} at least ${formatHours(now.minimumDurationSeconds)} (was ${formatHours(was.minimumDurationSeconds)})`,
        );
      }
    }
  }
  const gateWas = before.healthGates;
  const gateNow = after.healthGates;
  if (gateWas && gateNow) {
    if (gateWas.maxFailureRateBps !== gateNow.maxFailureRateBps) {
      changes.push(
        `failure limit ${formatBps(gateNow.maxFailureRateBps)} (was ${formatBps(gateWas.maxFailureRateBps)})`,
      );
    }
    if (gateWas.minimumCompletedAttempts !== gateNow.minimumCompletedAttempts) {
      changes.push(
        `minimum finished attempts ${gateNow.minimumCompletedAttempts} (was ${gateWas.minimumCompletedAttempts})`,
      );
    }
  } else if (gateWas && !gateNow) {
    changes.push('health gate removed');
  } else if (!gateWas && gateNow) {
    changes.push('health gate added');
  }
  return changes;
}

function Cell({ width, children }: { width?: number; children: ReactNode }) {
  return (
    <Box sx={{ width, flex: width ? undefined : 1, display: 'flex', alignItems: 'center', gap: 1 }}>
      {children}
    </Box>
  );
}

function Was({ children }: { children: ReactNode }) {
  return <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>{children}</Typography>;
}

/**
 * Edit policy (ADR 0020): stages from the current one on and the health gate
 * of a scheduled, running or paused staged rollout. Passed stages are kept by
 * the server; once running, the current stage's share is fixed.
 */
export function EditRolloutDialog({
  rollout,
  channelName,
  startedBy,
  onClose,
}: {
  rollout: Rollout;
  channelName: string;
  startedBy: string | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const policy = rollout.policy ?? { stages: [] };
  const scheduled = rollout.status === 'scheduled';
  const current = scheduled ? 0 : (rollout.currentStage ?? 0);
  const passed = policy.stages.slice(0, current);
  const [drafts, setDrafts] = useState<Draft[]>(() => policy.stages.slice(current).map(toDraft));
  const gates = policy.healthGates;
  const [minAttempts, setMinAttempts] = useState(
    gates ? String(gates.minimumCompletedAttempts) : '',
  );
  const [maxFailure, setMaxFailure] = useState(gates ? String(gates.maxFailureRateBps / 100) : '');
  const [reason, setReason] = useState('');

  const editable = drafts.map(fromDraft);
  // Once running, the current stage keeps its share whatever the input shows.
  const sent = editable.map((stage, index) =>
    index === 0 && !scheduled
      ? { ...stage, targetBps: policy.stages[current]?.targetBps ?? stage.targetBps }
      : stage,
  );
  const after: RolloutPolicyInput = {
    stages: [...passed, ...sent],
    ...(gates
      ? {
          healthGates: {
            ...gates,
            minimumCompletedAttempts: Number(minAttempts),
            maxFailureRateBps: Math.round(Number(maxFailure) * 100),
          },
        }
      : {}),
  };
  const changes = policyChanges(policy, after);
  const localProblem =
    stageProblem(after.stages) ??
    (!scheduled && sent[1] !== undefined && sent[1].targetBps <= rollout.percentageBps
      ? `Stage ${current + 2} must be above the current ${formatBps(rollout.percentageBps)}.`
      : null);
  const body = {
    stages: sent,
    ...(after.healthGates ? { healthGates: after.healthGates } : {}),
    expectedPolicyVersion: rollout.policyVersion,
    expectedStage: rollout.currentStage ?? 0,
    ...(reason.trim() ? { reason: reason.trim() } : {}),
  };
  const parsed = EditRolloutPolicyRequestSchema.safeParse(body);

  const save = useApiMutation(
    () => {
      if (!parsed.success) {
        throw new Error('Check the stages and the health gate.');
      }
      return api.patch(`/v1/rollouts/${rollout.id}/policy`, parsed.data, RolloutSchema);
    },
    [['distribution'], ['rollout-decisions', rollout.id]],
    () => {
      toast(`Plan of the rollout of ${rollout.version} updated.`);
      onClose();
    },
  );
  const error = save.error instanceof ApiRequestError ? save.error : null;
  const changed = error?.code === 'rollout_changed';
  const serverProblems =
    error?.code === 'validation_failed'
      ? (FieldProblems.safeParse(error.details).data?.map((problem) => problem.message) ?? [])
      : [];

  const setDraft = (index: number, patch: Partial<Draft>) =>
    setDrafts((list) => list.map((draft, i) => (i === index ? { ...draft, ...patch } : draft)));
  const totalSeconds = after.stages
    .slice(current, -1)
    .reduce((sum, stage) => sum + stage.minimumDurationSeconds, 0);
  const original = (index: number) => policy.stages[current + index];

  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 640 } } }}>
      <Stack spacing={0.75} sx={{ px: 3.5, pt: 3, pb: 1 }}>
        <Typography sx={{ fontSize: 18, fontWeight: 600 }}>
          Edit the rollout of {rollout.version} in {channelName}
        </Typography>
        <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
          {scheduled
            ? 'Changes apply from the first stage. The release and the start time stay as they are.'
            : 'Changes apply from the current stage on. Passed stages, the release and the start time stay as they are.'}
        </Typography>
      </Stack>
      <DialogContent>
        <Stack spacing={2.25} sx={{ pt: 1 }}>
          <Stack spacing={0.75}>
            <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
              Release
            </Typography>
            <Stack
              direction="row"
              spacing={1}
              sx={{
                alignItems: 'center',
                px: 1.5,
                py: 1.125,
                bgcolor: tokens.surfaceSunken,
                border: `1px solid ${tokens.borderStrong}`,
              }}
            >
              <Mono size={13} weight={500}>
                {rollout.version}
              </Mono>
              <Typography sx={{ flexGrow: 1, fontSize: 12, color: tokens.textTertiary }}>
                {rollout.status}
                {!scheduled && ` · stage ${current + 1} of ${policy.stages.length}`}
                {startedBy && ` · started by ${startedBy}`}
              </Typography>
              <Lock size={13} color={tokens.textTertiary} />
            </Stack>
          </Stack>

          <Box sx={{ border: `1px solid ${tokens.border}` }}>
            <Stack
              direction="row"
              spacing={1.5}
              sx={{
                px: 1.75,
                py: 0.875,
                bgcolor: tokens.surfaceHeader,
                borderBottom: `1px solid ${tokens.border}`,
              }}
            >
              <Cell width={28}>
                <Eyebrow>#</Eyebrow>
              </Cell>
              <Cell>
                <Eyebrow>Eligible (%)</Eyebrow>
              </Cell>
              <Cell>
                <Eyebrow>Stay at least (hours)</Eyebrow>
              </Cell>
              <Cell width={24}>{null}</Cell>
            </Stack>
            {passed.map((stage, index) => (
              <Stack
                key={`passed-${index}`}
                direction="row"
                spacing={1.5}
                sx={{
                  px: 1.75,
                  py: 0.875,
                  bgcolor: tokens.surfaceSunken,
                  borderBottom: `1px solid ${tokens.border}`,
                }}
              >
                <Cell width={28}>
                  <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
                    {index + 1}
                  </Typography>
                </Cell>
                <Cell>
                  <Mono size={12} color={tokens.textTertiary}>
                    {formatBps(stage.targetBps)}
                  </Mono>
                </Cell>
                <Cell>
                  <Mono size={12} color={tokens.textTertiary}>
                    {formatHours(stage.minimumDurationSeconds)}
                  </Mono>
                  <Was>passed</Was>
                </Cell>
                <Cell width={24}>
                  <Lock size={13} color={tokens.textTertiary} />
                </Cell>
              </Stack>
            ))}
            {drafts.map((draft, index) => {
              const absolute = current + index;
              const last = index === drafts.length - 1;
              const isCurrent = index === 0 && !scheduled;
              const was = original(index);
              const now = sent[index];
              return (
                <Stack
                  key={`stage-${index}`}
                  direction="row"
                  spacing={1.5}
                  sx={{
                    px: 1.75,
                    py: 0.5,
                    bgcolor: isCurrent ? tokens.accentSoft : undefined,
                    borderBottom: `1px solid ${tokens.border}`,
                  }}
                >
                  <Cell width={28}>
                    <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
                      {absolute + 1}
                    </Typography>
                  </Cell>
                  <Cell>
                    {isCurrent ? (
                      <>
                        <Mono size={12} color={tokens.textSecondary}>
                          {formatBps(was?.targetBps ?? 0)}
                        </Mono>
                        <Typography sx={{ fontSize: 11, fontWeight: 500, color: tokens.accent }}>
                          current · entered {time(rollout.stageEnteredAt)}
                        </Typography>
                      </>
                    ) : (
                      <>
                        <TextField
                          size="small"
                          type="number"
                          value={draft.percent}
                          sx={{ ...compactInput, width: 90 }}
                          slotProps={{
                            htmlInput: {
                              'aria-label': `Stage ${absolute + 1} eligible percent`,
                              step: 'any',
                            },
                          }}
                          onChange={(event) => setDraft(index, { percent: event.target.value })}
                        />
                        {was && now && was.targetBps !== now.targetBps && (
                          <Was>was {formatBps(was.targetBps)}</Was>
                        )}
                      </>
                    )}
                  </Cell>
                  <Cell>
                    {last ? (
                      <Mono>— completes</Mono>
                    ) : (
                      <>
                        <TextField
                          size="small"
                          type="number"
                          value={draft.hours}
                          sx={{ ...compactInput, width: 90 }}
                          slotProps={{
                            htmlInput: {
                              'aria-label': `Stage ${absolute + 1} minimum hours`,
                              step: 'any',
                              min: 0,
                            },
                          }}
                          onChange={(event) => setDraft(index, { hours: event.target.value })}
                        />
                        {was &&
                          now &&
                          was.minimumDurationSeconds !== now.minimumDurationSeconds && (
                            <Was>was {formatHours(was.minimumDurationSeconds)}</Was>
                          )}
                      </>
                    )}
                  </Cell>
                  <Cell width={24}>
                    {isCurrent ? (
                      <Lock size={13} color={tokens.textTertiary} />
                    ) : (
                      <IconButton
                        size="small"
                        aria-label={`Remove stage ${absolute + 1}`}
                        disabled={drafts.length === 1 || (!scheduled && drafts.length === 2)}
                        onClick={() => setDrafts((list) => list.filter((_, i) => i !== index))}
                        sx={{ color: tokens.textTertiary }}
                      >
                        <X size={14} />
                      </IconButton>
                    )}
                  </Cell>
                </Stack>
              );
            })}
            <Button
              size="small"
              startIcon={<Plus size={12} />}
              disabled={passed.length + drafts.length >= 20}
              onClick={() =>
                setDrafts((list) => [
                  ...list.slice(0, -1),
                  { percent: '', hours: '4' },
                  ...list.slice(-1),
                ])
              }
              sx={{ m: 0.5 }}
            >
              Add stage
            </Button>
          </Box>
          {localProblem && (
            <Typography sx={{ fontSize: 12, color: tokens.danger }}>{localProblem}</Typography>
          )}

          {gates && (
            <Stack spacing={1.25}>
              <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.textSecondary }}>
                Health gate for every stage
              </Typography>
              <Stack direction="row" spacing={1.5}>
                <Field
                  label={
                    Number(minAttempts) !== gates.minimumCompletedAttempts
                      ? `Minimum finished attempts · was ${gates.minimumCompletedAttempts}`
                      : 'Minimum finished attempts'
                  }
                  type="number"
                  value={minAttempts}
                  onChange={(event) => setMinAttempts(event.target.value)}
                  slotProps={{ htmlInput: { min: 1, style: { fontFamily: tokens.fontData } } }}
                />
                <Field
                  label={
                    Math.round(Number(maxFailure) * 100) !== gates.maxFailureRateBps
                      ? `Maximum failure rate (%) · was ${formatBps(gates.maxFailureRateBps)}`
                      : 'Maximum failure rate (%)'
                  }
                  type="number"
                  value={maxFailure}
                  onChange={(event) => setMaxFailure(event.target.value)}
                  slotProps={{
                    htmlInput: {
                      min: 0,
                      max: 100,
                      step: 'any',
                      style: { fontFamily: tokens.fontData },
                    },
                  }}
                />
              </Stack>
            </Stack>
          )}

          <Field
            label="Reason · shown in the decision history (optional)"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            slotProps={{ htmlInput: { maxLength: 500 } }}
          />

          {changed ? (
            <Stack
              direction="row"
              spacing={1.25}
              sx={{ alignItems: 'flex-start', px: 1.5, py: 1.25, bgcolor: tokens.warningSoft }}
            >
              <TriangleAlert
                size={14}
                color={tokens.warning}
                style={{ flexShrink: 0, marginTop: 2 }}
              />
              <Typography sx={{ fontSize: 12, lineHeight: 1.45 }}>
                The rollout changed while you were editing (the scheduler or someone else moved it).
                Nothing was saved; reload it and edit again.
              </Typography>
            </Stack>
          ) : serverProblems.length > 0 ? (
            <Stack spacing={0.5}>
              {serverProblems.map((message) => (
                <Typography key={message} sx={{ fontSize: 12, color: tokens.danger }}>
                  {message}
                </Typography>
              ))}
            </Stack>
          ) : (
            <MutationError error={save.error} />
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Typography sx={{ flexGrow: 1, fontSize: 12, color: tokens.textSecondary }}>
          {changes.length === 0
            ? 'No changes yet'
            : `${changes.length} ${changes.length === 1 ? 'change' : 'changes'}${
                localProblem === null
                  ? ` · reaches 100% after at least ${formatHours(totalSeconds)} if every gate passes`
                  : ''
              }`}
        </Typography>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        {changed ? (
          <Button
            variant="contained"
            onClick={() => {
              void queryClient.invalidateQueries({ queryKey: ['distribution'] });
              onClose();
            }}
          >
            Reload the rollout
          </Button>
        ) : (
          <Button
            variant="contained"
            startIcon={<Check />}
            disabled={
              changes.length === 0 || localProblem !== null || !parsed.success || save.isPending
            }
            onClick={() => save.mutate(undefined)}
          >
            Save changes
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

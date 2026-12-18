import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  FormControlLabel,
  IconButton,
  MenuItem,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import {
  ChannelReleaseSchema,
  ReleaseSchema,
  RolloutSchema,
  StartRolloutRequestSchema,
  pageSchema,
  type Channel,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { Play, Plus, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { z } from 'zod';
import { api } from '../api/client';
import { MutationError, useApiMutation } from '../components/mutation';
import { Eyebrow, Field, Mono } from '../components/ui';
import { tokens } from '../theme';
import { shortKey } from './ReleasesPage';

const ReleasePage = pageSchema(ReleaseSchema);
const ChannelReleaseList = z.array(ChannelReleaseSchema);

interface StageDraft {
  percent: string;
  hours: string;
}

/** HANDOVER §8 example policy as the starting point. */
const DEFAULT_STAGES: StageDraft[] = [
  { percent: '5', hours: '2' },
  { percent: '15', hours: '4' },
  { percent: '30', hours: '6' },
  { percent: '50', hours: '12' },
  { percent: '100', hours: '0' },
];

export const formatHours = (seconds: number): string => {
  if (seconds < 3600) {
    return `${Math.round(seconds / 60)} min`;
  }
  const hours = seconds / 3600;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;
};

/** Client-side mirror of the domain's policy rules, for messages only. */
export function stageProblem(stages: { targetBps: number; minimumDurationSeconds: number }[]) {
  if (stages.length === 0) return 'Add at least one stage.';
  if (stages.length > 20) return 'At most 20 stages.';
  for (const stage of stages) {
    if (!Number.isInteger(stage.targetBps) || stage.targetBps <= 0 || stage.targetBps > 10000) {
      return 'Each stage needs a share between 0.01% and 100%.';
    }
    if (!Number.isInteger(stage.minimumDurationSeconds) || stage.minimumDurationSeconds < 0) {
      return 'Minimum times must be zero or more hours.';
    }
  }
  for (let index = 1; index < stages.length; index += 1) {
    if ((stages[index]?.targetBps ?? 0) <= (stages[index - 1]?.targetBps ?? 0)) {
      return 'Each stage must reach a larger share than the one before.';
    }
  }
  if (stages[stages.length - 1]?.targetBps !== 10000) return 'The last stage must reach 100%.';
  return null;
}

function ModeOption({
  selected,
  label,
  help,
  onClick,
}: {
  selected: boolean;
  label: string;
  help: string;
  onClick: () => void;
}) {
  return (
    <Box
      component="button"
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      sx={{
        flex: 1,
        textAlign: 'left',
        cursor: 'pointer',
        px: 1.75,
        py: 1.25,
        border: 0,
        borderBottom: `2px solid ${selected ? tokens.accent : 'transparent'}`,
        bgcolor: selected ? tokens.accentSoft : tokens.surface,
        fontFamily: tokens.fontUi,
      }}
    >
      <Typography sx={{ fontWeight: 600, color: selected ? tokens.accent : tokens.ink }}>
        {label}
      </Typography>
      <Typography sx={{ fontSize: 11, color: tokens.textSecondary }}>{help}</Typography>
    </Box>
  );
}

function Cell({ width, children }: { width?: number; children: ReactNode }) {
  return (
    <Box sx={{ width, flex: width ? undefined : 1, display: 'flex', alignItems: 'center' }}>
      {children}
    </Box>
  );
}

const compactInput = {
  '& .MuiOutlinedInput-input': { py: '4px', px: 1, fontFamily: tokens.fontData, fontSize: 12 },
} as const;

export function StartRolloutDialog({
  appId,
  channel,
  baselineVersion,
  onClose,
}: {
  appId: string;
  channel: Channel;
  baselineVersion: string | null;
  onClose: () => void;
}) {
  const releases = useQuery({
    queryKey: ['releases', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/releases?limit=100`, ReleasePage, signal),
  });
  const channelReleases = useQuery({
    queryKey: ['channel-releases', channel.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/channels/${channel.id}/releases`, ChannelReleaseList, signal),
  });
  const withdrawn = new Set(
    channelReleases.data
      ?.filter((entry) => entry.withdrawnAt !== null)
      .map((entry) => entry.releaseId) ?? [],
  );
  const offerable =
    releases.data?.items.filter(
      (release) =>
        release.status === 'published' &&
        !withdrawn.has(release.id) &&
        release.version !== baselineVersion,
    ) ?? [];

  const [releaseId, setReleaseId] = useState('');
  const [mode, setMode] = useState<'staged' | 'fixed'>('staged');
  const [percent, setPercent] = useState('10');
  const [stages, setStages] = useState<StageDraft[]>(DEFAULT_STAGES);
  const [minAttempts, setMinAttempts] = useState('100');
  const [maxFailure, setMaxFailure] = useState('5.0');
  const [startMode, setStartMode] = useState<'now' | 'later'>('now');
  const [startsAt, setStartsAt] = useState('');

  const policyStages = stages.map((stage) => ({
    targetBps: Math.round(Number(stage.percent) * 100),
    minimumDurationSeconds: Math.round(Number(stage.hours) * 3600),
  }));
  const problem = mode === 'staged' ? stageProblem(policyStages) : null;
  const body =
    mode === 'fixed'
      ? { releaseId, percentageBps: Math.round(Number(percent) * 100) }
      : {
          releaseId,
          policy: {
            stages: policyStages,
            healthGates: {
              windowSeconds: 7200,
              minimumCompletedAttempts: Number(minAttempts),
              maxFailureRateBps: Math.round(Number(maxFailure) * 100),
              onInsufficientData: 'hold' as const,
              onThresholdExceeded: 'pause' as const,
            },
          },
          ...(startMode === 'later' && startsAt
            ? { startsAt: new Date(startsAt).toISOString() }
            : {}),
        };
  const parsed = StartRolloutRequestSchema.safeParse(body);
  const totalSeconds = policyStages
    .slice(0, -1)
    .reduce((sum, stage) => sum + stage.minimumDurationSeconds, 0);

  const start = useApiMutation(
    () => {
      if (!parsed.success) {
        throw new Error('Check the rollout settings.');
      }
      return api.post(`/v1/channels/${channel.id}/rollouts`, parsed.data, RolloutSchema);
    },
    [
      ['distribution', channel.id],
      ['channel-releases', channel.id],
    ],
    onClose,
  );
  const ready =
    releaseId !== '' &&
    parsed.success &&
    problem === null &&
    (startMode === 'now' || mode === 'fixed' || startsAt !== '');

  const setStage = (index: number, patch: Partial<StageDraft>) =>
    setStages((current) =>
      current.map((stage, i) => (i === index ? { ...stage, ...patch } : stage)),
    );

  return (
    <Dialog open onClose={onClose} maxWidth={false} slotProps={{ paper: { sx: { width: 640 } } }}>
      <Stack spacing={0.75} sx={{ px: 3.5, pt: 3, pb: 1 }}>
        <Typography sx={{ fontSize: 18, fontWeight: 600 }}>
          Start a rollout in {channel.name}
        </Typography>
        <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
          Only published releases newer than the channel baseline can roll out. One rollout per
          channel at a time.
        </Typography>
      </Stack>
      <DialogContent>
        <Stack spacing={2.25} sx={{ pt: 1 }}>
          <Field
            select
            label="Release"
            value={releaseId}
            onChange={(event) => setReleaseId(event.target.value)}
            help={
              releases.isSuccess && offerable.length === 0
                ? 'No published release can roll out here. Publish one from your pipeline first.'
                : undefined
            }
          >
            {offerable.map((release) => (
              <MenuItem key={release.id} value={release.id} sx={{ gap: 1 }}>
                <Mono size={13} weight={500}>
                  {release.version}
                </Mono>
                <Typography component="span" sx={{ fontSize: 12, color: tokens.textTertiary }}>
                  {[
                    release.publishedAt &&
                      `published ${new Date(release.publishedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`,
                    release.signedManifest && `signed ${shortKey(release.signedManifest.keyId)}`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Typography>
              </MenuItem>
            ))}
          </Field>

          <Stack
            direction="row"
            role="radiogroup"
            aria-label="Rollout mode"
            sx={{ border: `1px solid ${tokens.borderStrong}` }}
          >
            <ModeOption
              selected={mode === 'staged'}
              label="Staged policy"
              help="Advances by stages behind health gates"
              onClick={() => setMode('staged')}
            />
            <ModeOption
              selected={mode === 'fixed'}
              label="Fixed percentage"
              help="Stays where you put it until you change it"
              onClick={() => setMode('fixed')}
            />
          </Stack>

          {mode === 'fixed' ? (
            <Field
              label="Eligible share (%)"
              type="number"
              value={percent}
              help="100% completes at once and makes the release the channel baseline."
              onChange={(event) => setPercent(event.target.value)}
              slotProps={{ htmlInput: { min: 0.01, max: 100, step: 'any' } }}
            />
          ) : (
            <>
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
                {stages.map((stage, index) => {
                  const last = index === stages.length - 1;
                  return (
                    <Stack
                      key={index}
                      direction="row"
                      spacing={1.5}
                      sx={{ px: 1.75, py: 0.5, borderBottom: `1px solid ${tokens.border}` }}
                    >
                      <Cell width={28}>
                        <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
                          {index + 1}
                        </Typography>
                      </Cell>
                      <Cell>
                        <TextField
                          size="small"
                          type="number"
                          value={stage.percent}
                          sx={compactInput}
                          slotProps={{
                            htmlInput: {
                              'aria-label': `Stage ${index + 1} eligible percent`,
                              step: 'any',
                            },
                          }}
                          onChange={(event) => setStage(index, { percent: event.target.value })}
                        />
                      </Cell>
                      <Cell>
                        {last ? (
                          <Mono>— completes</Mono>
                        ) : (
                          <TextField
                            size="small"
                            type="number"
                            value={stage.hours}
                            sx={compactInput}
                            slotProps={{
                              htmlInput: {
                                'aria-label': `Stage ${index + 1} minimum hours`,
                                step: 'any',
                                min: 0,
                              },
                            }}
                            onChange={(event) => setStage(index, { hours: event.target.value })}
                          />
                        )}
                      </Cell>
                      <Cell width={24}>
                        <IconButton
                          size="small"
                          aria-label={`Remove stage ${index + 1}`}
                          disabled={stages.length === 1}
                          onClick={() =>
                            setStages((current) => current.filter((_, i) => i !== index))
                          }
                          sx={{ color: tokens.textTertiary }}
                        >
                          <X size={14} />
                        </IconButton>
                      </Cell>
                    </Stack>
                  );
                })}
                <Button
                  size="small"
                  startIcon={<Plus size={12} />}
                  disabled={stages.length >= 20}
                  onClick={() =>
                    setStages((current) => [
                      ...current.slice(0, -1),
                      { percent: '', hours: '4' },
                      ...current.slice(-1),
                    ])
                  }
                  sx={{ m: 0.5 }}
                >
                  Add stage
                </Button>
              </Box>
              {problem && (
                <Typography sx={{ fontSize: 12, color: tokens.danger }}>{problem}</Typography>
              )}
              <Stack spacing={1.25}>
                <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.textSecondary }}>
                  Health gate for every stage
                </Typography>
                <Stack direction="row" spacing={1.5}>
                  <Field
                    label="Minimum finished attempts"
                    type="number"
                    value={minAttempts}
                    onChange={(event) => setMinAttempts(event.target.value)}
                    slotProps={{ htmlInput: { min: 1, style: { fontFamily: tokens.fontData } } }}
                  />
                  <Field
                    label="Maximum failure rate (%)"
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
                <Stack direction="row" spacing={1.5}>
                  <Field label="When there is not enough data" value="Hold the stage" disabled />
                  <Field
                    label="When the failure rate is exceeded"
                    value="Pause for a decision"
                    disabled
                  />
                </Stack>
              </Stack>
              <Stack direction="row" spacing={2.5} sx={{ alignItems: 'center' }}>
                <Typography sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}>
                  Start
                </Typography>
                <RadioGroup
                  row
                  value={startMode}
                  onChange={(event) =>
                    setStartMode(event.target.value === 'later' ? 'later' : 'now')
                  }
                >
                  <FormControlLabel value="now" control={<Radio size="small" />} label="Now" />
                  <FormControlLabel
                    value="later"
                    control={<Radio size="small" />}
                    label="At a set time"
                  />
                </RadioGroup>
                {startMode === 'later' && (
                  <TextField
                    size="small"
                    type="datetime-local"
                    value={startsAt}
                    onChange={(event) => setStartsAt(event.target.value)}
                    slotProps={{ htmlInput: { 'aria-label': 'Start time' } }}
                  />
                )}
              </Stack>
            </>
          )}
          <MutationError error={start.error} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Typography sx={{ flexGrow: 1, fontSize: 12, color: tokens.textSecondary }}>
          {mode === 'staged' && problem === null
            ? `Reaches 100% after at least ${formatHours(totalSeconds)} if every gate passes`
            : mode === 'fixed'
              ? 'Stays at this share until someone advances it'
              : ''}
        </Typography>
        <Button variant="outlined" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          startIcon={<Play />}
          disabled={!ready || start.isPending}
          onClick={() => start.mutate(undefined)}
        >
          Start rollout
        </Button>
      </DialogActions>
    </Dialog>
  );
}

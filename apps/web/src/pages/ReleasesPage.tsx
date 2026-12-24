import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  Skeleton,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import {
  ChannelDistributionSchema,
  ChannelSchema,
  ReleaseSchema,
  pageSchema,
  type Application,
  type Artifact,
  type Release,
} from '@shipmap/contracts';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Terminal } from 'lucide-react';
import { Suspense, lazy, useEffect, useState } from 'react';
import { ApiRequestError, api } from '../api/client';
import { MutationError, useApiMutation } from '../components/mutation';
import { useToast } from '../components/toast';
import { Field, Mono, PageBody, PageHeader, Panel, StatusBadge, type Tone } from '../components/ui';
import { dropUnsaved, unsavedOf, type UnsavedNotes } from '../notes/unsaved';
import { tokens } from '../theme';

/** The editor in it is large, and most visits to this page do not need it. */
const ReleaseNotesDialog = lazy(() => import('./ReleaseNotesDialog'));

/** Plain-text marks until the design covers verification (ADR 0015). */
const ARTIFACT_NOTE: Record<Artifact['status'], string> = {
  pending: ' (pending upload)',
  verifying: ' (verifying)',
  finalized: '',
  rejected: ' (rejected)',
};

const ReleasePage = pageSchema(ReleaseSchema);
const ChannelPage = pageSchema(ChannelSchema);
const STATUS_TONE: Record<Release['status'], Tone> = {
  draft: 'neutral',
  published: 'success',
  revoked: 'danger',
};

export const shortKey = (keyId: string): string =>
  keyId.length > 14 ? `${keyId.slice(0, 8)}…${keyId.slice(-4)}` : keyId;

const formatMoment = (value: string): string =>
  new Date(value).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

const shortDay = (value: string): string =>
  new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

function Code({ children }: { children: string }) {
  return (
    <Mono size={12} color="#D5DAE1">
      {children}
    </Mono>
  );
}

export function ReleasesPage({
  app,
  userId,
  canPublish,
}: {
  app: Application;
  userId: string | null;
  canPublish: boolean;
}) {
  const toast = useToast();
  const releases = useQuery({
    queryKey: ['releases', app.id],
    // Releases published by the pipeline meanwhile appear when the tab regains focus.
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/releases?limit=100`, ReleasePage, signal),
  });
  const channels = useQuery({
    queryKey: ['channels', app.id],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${app.id}/channels?limit=100`, ChannelPage, signal),
  });
  const channelItems = channels.data?.items ?? [];
  const distributions = useQueries({
    queries: channelItems.map((channel) => ({
      queryKey: ['distribution', channel.id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get(`/v1/channels/${channel.id}/distribution`, ChannelDistributionSchema, signal),
    })),
  });
  /** Where a release is live: "stable · baseline", "beta · rolling out 15%". */
  const whereOf = (release: Release): string[] =>
    channelItems.flatMap((channel, index) => {
      const data = distributions[index]?.data;
      if (!data) return [];
      const rollout = data.activeRollout;
      if (rollout && rollout.releaseId === release.id) {
        return [
          `${channel.slug} · ${rollout.status === 'paused' ? 'paused at' : rollout.status === 'scheduled' ? 'scheduled' : 'rolling out'}${rollout.status === 'scheduled' ? '' : ` ${rollout.percentageBps / 100}%`}`,
        ];
      }
      return data.baseline?.releaseId === release.id ? [`${channel.slug} · baseline`] : [];
    });

  const [showingNotes, setShowingNotes] = useState<{
    release: Release;
    unsaved?: UnsavedNotes;
  } | null>(null);
  // Text that was being written when the session ended or the page was
  // reloaded opens by itself: nobody would look for it.
  const loaded = releases.data?.items;
  useEffect(() => {
    if (!loaded || userId === null || !canPublish) return;
    for (const unsaved of unsavedOf(userId, app.id)) {
      const release = loaded.find((item) => item.id === unsaved.releaseId);
      if (!release) continue;
      if (release.notes === unsaved.notes) {
        // It was saved after all; only the answer got lost.
        dropUnsaved(release.id);
        continue;
      }
      setShowingNotes((shown) => shown ?? { release, unsaved });
      return;
    }
  }, [loaded, userId, app.id, canPublish]);
  /** What the notes link does. Editing needs releases.write, which has the roles of publishing. */
  const notesAction = (release: Release): string | null => {
    if (canPublish && release.status === 'draft') return release.notes ? 'Edit' : 'Add';
    return release.notes ? 'View' : null;
  };

  const [revoking, setRevoking] = useState<Release | null>(null);
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');
  const close = () => {
    setRevoking(null);
    setReason('');
    setTyped('');
    revoke.reset();
  };
  const revoke = useApiMutation(
    (release: Release) =>
      api.post(`/v1/releases/${release.id}/revoke`, { reason: reason.trim() }, ReleaseSchema),
    [['releases', app.id], ['distribution'], ['rollout-decisions']],
    (release) => {
      const where = revoking ? whereOf(revoking).filter((line) => !line.includes('baseline')) : [];
      toast(
        where.length > 0
          ? `${release.version} revoked · its ${where.map((line) => line.split(' · ')[0]).join(', ')} rollout was revoked`
          : `${release.version} revoked`,
      );
      close();
    },
  );
  const conflict = revoke.error instanceof ApiRequestError && revoke.error.status === 409;
  const items = releases.data?.items ?? [];

  return (
    <>
      <PageHeader
        breadcrumb={`${app.name}  /  Releases`}
        title="Releases"
        actions={
          <Stack
            direction="row"
            spacing={1}
            sx={{ alignItems: 'center', px: 1.5, py: '7px', bgcolor: tokens.surfaceSunken }}
          >
            <Terminal size={14} color={tokens.textSecondary} />
            <Mono color={tokens.textSecondary}>shipmap release publish</Mono>
            <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
              from your build pipeline
            </Typography>
          </Stack>
        }
      />
      <PageBody>
        {releases.isError ? (
          <Panel padded>
            <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
              <Typography sx={{ flexGrow: 1, color: tokens.danger }}>
                Could not load releases.
              </Typography>
              <Button variant="outlined" onClick={() => void releases.refetch()}>
                Retry
              </Button>
            </Stack>
          </Panel>
        ) : releases.isSuccess && items.length === 0 ? (
          <Panel padded>
            <Stack spacing={1.5}>
              <Typography sx={{ fontSize: 15, fontWeight: 600 }}>No releases yet</Typography>
              <Typography sx={{ color: tokens.textSecondary }}>
                Releases are created only by your build pipeline with the <code>shipmap</code> CLI;
                the dashboard never builds or signs.
              </Typography>
              <Stack
                spacing={0.5}
                sx={{ bgcolor: tokens.sidebar, px: 2, py: 1.5, alignSelf: 'flex-start' }}
              >
                <Code>$ shipmap release create --version 1.0.0</Code>
                <Code>$ shipmap artifact upload app.msi</Code>
                <Code>$ shipmap release publish --signing-key key.json</Code>
              </Stack>
            </Stack>
          </Panel>
        ) : (
          <Panel>
            <Table>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ width: 170 }}>Version</TableCell>
                  <TableCell sx={{ width: 150 }}>Status</TableCell>
                  <TableCell>Artifacts</TableCell>
                  <TableCell sx={{ width: 84 }}>Notes</TableCell>
                  <TableCell sx={{ width: 150 }}>Signed by</TableCell>
                  <TableCell sx={{ width: 150 }}>Published</TableCell>
                  {canPublish && <TableCell sx={{ width: 120 }} />}
                </TableRow>
              </TableHead>
              <TableBody>
                {releases.isPending
                  ? [0, 1, 2].map((row) => (
                      <TableRow key={row} sx={{ height: 58 }}>
                        <TableCell colSpan={canPublish ? 7 : 6}>
                          <Skeleton width="70%" />
                        </TableCell>
                      </TableRow>
                    ))
                  : items.map((release) => {
                      const where =
                        release.status === 'revoked'
                          ? release.revokeReason
                            ? [release.revokeReason]
                            : []
                          : whereOf(release);
                      const action = notesAction(release);
                      return (
                        <TableRow key={release.id} sx={{ height: 58 }}>
                          <TableCell>
                            <Stack spacing={0.25}>
                              <Mono size={14} weight={500}>
                                {release.version}
                              </Mono>
                              {where.length > 0 && (
                                <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>
                                  {where.join(' · ')}
                                </Typography>
                              )}
                            </Stack>
                          </TableCell>
                          <TableCell>
                            <StatusBadge
                              tone={STATUS_TONE[release.status]}
                              label={release.status}
                            />
                          </TableCell>
                          <TableCell>
                            <Mono color={tokens.textSecondary}>
                              {release.artifacts
                                .map(
                                  (a) =>
                                    `${a.platform}/${a.arch}/${a.packageType}${ARTIFACT_NOTE[a.status]}`,
                                )
                                .join(' · ') || '—'}
                            </Mono>
                          </TableCell>
                          <TableCell>
                            {action ? (
                              <Button
                                size="small"
                                aria-label={`${action} notes of ${release.version}`}
                                onClick={() => setShowingNotes({ release })}
                                sx={{ mx: -1.25 }}
                              >
                                {action}
                              </Button>
                            ) : (
                              <Mono color={tokens.textSecondary}>—</Mono>
                            )}
                          </TableCell>
                          <TableCell>
                            <Mono color={tokens.textSecondary}>
                              {release.signedManifest
                                ? shortKey(release.signedManifest.keyId)
                                : '—'}
                            </Mono>
                          </TableCell>
                          <TableCell>
                            <Mono color={tokens.textSecondary}>
                              {release.publishedAt ? formatMoment(release.publishedAt) : '—'}
                            </Mono>
                          </TableCell>
                          {canPublish && (
                            <TableCell align="right">
                              {release.status === 'published' ? (
                                <Button
                                  size="small"
                                  onClick={() => setRevoking(release)}
                                  sx={{
                                    color: tokens.danger,
                                    border: `1px solid ${tokens.dangerSoft}`,
                                    '&:hover': { bgcolor: tokens.dangerSoft },
                                  }}
                                >
                                  Revoke
                                </Button>
                              ) : release.status === 'draft' ? (
                                <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
                                  Awaiting CLI
                                </Typography>
                              ) : (
                                <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
                                  {release.revokedAt
                                    ? `revoked ${shortDay(release.revokedAt)}`
                                    : ''}
                                </Typography>
                              )}
                            </TableCell>
                          )}
                        </TableRow>
                      );
                    })}
              </TableBody>
            </Table>
          </Panel>
        )}
      </PageBody>

      <Suspense fallback={null}>
        {showingNotes && userId !== null && (
          <ReleaseNotesDialog
            {...showingNotes}
            userId={userId}
            canEdit={canPublish}
            onClose={() => setShowingNotes(null)}
          />
        )}
      </Suspense>

      <Dialog
        open={revoking !== null}
        onClose={close}
        maxWidth={false}
        slotProps={{ paper: { sx: { width: 520 } } }}
      >
        {revoking && (
          <>
            <Stack spacing={0.75} sx={{ px: 3.5, pt: 3, pb: 2 }}>
              <Typography sx={{ fontSize: 18, fontWeight: 600 }}>
                Revoke {revoking.version} everywhere?
              </Typography>
              <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                {[
                  revoking.signedManifest && `Signed by ${shortKey(revoking.signedManifest.keyId)}`,
                  revoking.publishedAt && `published ${formatMoment(revoking.publishedAt)}`,
                  ...whereOf(revoking),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Typography>
            </Stack>
            <Box sx={{ px: 3.5 }}>
              <Stack spacing={1} sx={{ bgcolor: tokens.dangerSoft, px: 2, py: 1.75 }}>
                <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.danger }}>
                  This is permanent
                </Typography>
                {[
                  (() => {
                    const rolling = whereOf(revoking)
                      .filter((line) => !line.endsWith('baseline'))
                      .map((line) => line.split(' · ')[0]);
                    return rolling.length > 0
                      ? `No channel offers ${revoking.version} again; its ${rolling.join(', ')} rollout${rolling.length > 1 ? 's are' : ' is'} revoked now.`
                      : `No channel offers ${revoking.version} again.`;
                  })(),
                  `Installations running ${revoking.version} are told it was revoked and are offered a higher release when one is available.`,
                  'Updates already installed stay installed. Ship a fixed version to recover.',
                ].map((line) => (
                  <Stack key={line} direction="row" spacing={1}>
                    <Typography sx={{ fontSize: 12, color: tokens.danger }}>—</Typography>
                    <Typography sx={{ fontSize: 12, color: '#7A211B' }}>{line}</Typography>
                  </Stack>
                ))}
              </Stack>
            </Box>
            <DialogContent sx={{ pt: 2.5 }}>
              <Stack spacing={2}>
                <Field
                  label="Reason · recorded in the audit log"
                  value={reason}
                  autoFocus
                  slotProps={{ htmlInput: { maxLength: 500 } }}
                  onChange={(event) => setReason(event.target.value)}
                />
                <Field
                  label={`Type ${revoking.version} to confirm`}
                  value={typed}
                  onChange={(event) => setTyped(event.target.value)}
                  slotProps={{ htmlInput: { style: { fontFamily: tokens.fontData } } }}
                />
                {conflict ? (
                  <Typography sx={{ fontSize: 12, color: tokens.danger }}>
                    The release is already revoked or no longer published. Close this dialog to see
                    its current state.
                  </Typography>
                ) : (
                  <MutationError error={revoke.error} />
                )}
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button variant="outlined" onClick={close}>
                Keep release
              </Button>
              <Button
                variant="contained"
                color="error"
                disabled={
                  !reason.trim() || typed !== revoking.version || revoke.isPending || conflict
                }
                onClick={() => revoke.mutate(revoking)}
              >
                Revoke release
              </Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </>
  );
}

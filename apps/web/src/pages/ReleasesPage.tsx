import {
  Alert,
  Button,
  Chip,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { ReleaseSchema, pageSchema, type Release } from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../api/client';
import { ConfirmDialog, MutationError, useApiMutation } from '../components/mutation';
import { QueryState, formatDate } from '../components/status';

const ReleasePage = pageSchema(ReleaseSchema);
const STATUS_COLOR = { draft: 'default', published: 'success', revoked: 'error' } as const;

export function ReleasesPage({ appId, canPublish }: { appId: string; canPublish: boolean }) {
  const releases = useQuery({
    queryKey: ['releases', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/releases?limit=100`, ReleasePage, signal),
  });
  const [revoking, setRevoking] = useState<Release | null>(null);
  const [reason, setReason] = useState('');
  const revoke = useApiMutation(
    (release: Release) => api.post(`/v1/releases/${release.id}/revoke`, { reason }, ReleaseSchema),
    [['releases', appId], ['distribution'], ['rollout-decisions']],
    () => {
      setRevoking(null);
      setReason('');
    },
  );

  return (
    <>
      <Typography variant="h6" sx={{ mb: 1 }}>
        Releases
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Releases are created, uploaded and signed by your build pipeline with the{' '}
        <code>shipmap</code> CLI; Shipmap never builds or signs artifacts.
      </Typography>
      <QueryState query={releases} empty={(page) => page.items.length === 0}>
        {(page) => (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Version</TableCell>
                <TableCell>Status</TableCell>
                <TableCell>Artifacts</TableCell>
                <TableCell>Signed by key</TableCell>
                <TableCell>Published</TableCell>
                <TableCell>Revoked</TableCell>
                {canPublish && <TableCell />}
              </TableRow>
            </TableHead>
            <TableBody>
              {page.items.map((release) => (
                <TableRow key={release.id}>
                  <TableCell>{release.version}</TableCell>
                  <TableCell>
                    <Chip
                      size="small"
                      label={release.status}
                      color={STATUS_COLOR[release.status]}
                    />
                  </TableCell>
                  <TableCell>
                    {release.artifacts
                      .map(
                        (a) =>
                          `${a.platform}/${a.arch}/${a.packageType}${a.status === 'pending' ? ' (pending)' : ''}`,
                      )
                      .join(', ') || '—'}
                  </TableCell>
                  <TableCell>{release.signedManifest?.keyId ?? '—'}</TableCell>
                  <TableCell>{formatDate(release.publishedAt)}</TableCell>
                  <TableCell>
                    {release.revokedAt
                      ? `${formatDate(release.revokedAt)} — ${release.revokeReason ?? ''}`
                      : '—'}
                  </TableCell>
                  {canPublish && (
                    <TableCell align="right">
                      {release.status === 'published' && (
                        <Button size="small" color="error" onClick={() => setRevoking(release)}>
                          Revoke
                        </Button>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </QueryState>
      <MutationError error={revoke.error} />
      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke ${revoking?.version ?? ''} everywhere?`}
        confirmLabel="Revoke release"
        typeToConfirm={revoking?.version}
        confirmDisabled={!reason.trim()}
        busy={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking)}
        onClose={() => {
          setRevoking(null);
          setReason('');
        }}
      >
        <Stack spacing={2}>
          <Alert severity="error">
            Global revocation is permanent. The release stops being offered in every channel, its
            rollouts are revoked and installations running it are told so. It cannot uninstall
            updates or recall download URLs already issued; ship a fixed higher version to recover.
          </Alert>
          <TextField
            size="small"
            label="Reason (recorded in the audit log)"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </Stack>
      </ConfirmDialog>
    </>
  );
}

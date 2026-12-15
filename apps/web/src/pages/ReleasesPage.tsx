import { Chip, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { ReleaseSchema, pageSchema } from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { QueryState, formatDate } from '../components/status';

const ReleasePage = pageSchema(ReleaseSchema);
const STATUS_COLOR = { draft: 'default', published: 'success', revoked: 'error' } as const;

export function ReleasesPage({ appId }: { appId: string }) {
  const releases = useQuery({
    queryKey: ['releases', appId],
    queryFn: ({ signal }) =>
      api.get(`/v1/applications/${appId}/releases?limit=100`, ReleasePage, signal),
  });
  return (
    <>
      <Typography variant="h6" sx={{ mb: 2 }}>
        Releases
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
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </QueryState>
    </>
  );
}

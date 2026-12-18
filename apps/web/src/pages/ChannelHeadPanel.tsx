import { Box, Collapse, Link, Skeleton, Stack, Typography } from '@mui/material';
import {
  ChannelHeadSchema,
  ChannelHeadStatusSchema,
  pageSchema,
  type ChannelHead,
  type ChannelHeadStatus,
  type FreshnessMode,
  type HeadRelease,
} from '@shipmap/contracts';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api } from '../api/client';
import { Mono, StatusBadge, type Tone } from '../components/ui';
import { tokens } from '../theme';
import { moment } from './RolloutCard';

const HeadPage = pageSchema(ChannelHeadSchema);

const FRESHNESS_TONE: Record<ChannelHead['freshness'], Tone> = {
  fresh: 'success',
  expiring: 'warning',
  expired: 'danger',
};

const MODE_LABEL: Record<FreshnessMode, string> = {
  off: 'Server mode off',
  monitor: 'Server mode monitor',
  enforce: 'Server mode enforce',
};

/** "in 6 days", "in 5 h", "2 days ago". */
export function relativeTo(value: string, now = Date.now()): string {
  const minutes = Math.round((new Date(value).getTime() - now) / 60_000);
  const size = Math.abs(minutes);
  const text =
    size < 60
      ? `${size} min`
      : size < 48 * 60
        ? `${Math.round(size / 60)} h`
        : `${Math.round(size / 1440)} days`;
  return minutes >= 0 ? `in ${text}` : `${text} ago`;
}

/** Releases the server permits but the head omits, and listed ones no longer permitted. */
export function headDrift(
  head: ChannelHead,
  permitted: HeadRelease[],
): { missing: HeadRelease[]; stale: HeadRelease[] } {
  const same = (a: HeadRelease, b: HeadRelease) =>
    a.releaseId === b.releaseId && a.manifestSha256 === b.manifestSha256;
  return {
    missing: permitted.filter((release) => !head.releases.some((listed) => same(listed, release))),
    stale: head.releases.filter((listed) => !permitted.some((release) => same(listed, release))),
  };
}

const versions = (releases: HeadRelease[]): string =>
  releases.map((release) => release.version).join(', ');

function Warning({ tone, children }: { tone: 'warning' | 'danger'; children: ReactNode }) {
  const color = tone === 'danger' ? tokens.danger : tokens.warning;
  return (
    <Stack
      direction="row"
      spacing={1}
      sx={{
        alignItems: 'flex-start',
        px: 1.5,
        py: 1,
        bgcolor: tone === 'danger' ? tokens.dangerSoft : tokens.warningSoft,
      }}
    >
      <Box sx={{ color, display: 'flex', pt: '1px' }}>
        <TriangleAlert size={14} />
      </Box>
      <Typography sx={{ fontSize: 12, color }}>{children}</Typography>
    </Stack>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Stack spacing={0.25} sx={{ minWidth: 0 }}>
      <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>{label}</Typography>
      <Box sx={{ fontSize: 12 }}>{children}</Box>
    </Stack>
  );
}

function HeadHistory({ appId, slug }: { appId: string; slug: string }) {
  const history = useQuery({
    queryKey: ['channel-head', 'history', appId, slug],
    queryFn: ({ signal }) =>
      api.get(
        `/v1/applications/${appId}/channels/${encodeURIComponent(slug)}/heads?limit=5`,
        HeadPage,
        signal,
      ),
  });
  if (history.isPending) return <Skeleton variant="rectangular" height={40} />;
  if (history.isError)
    return (
      <Typography sx={{ fontSize: 12, color: tokens.danger }}>
        Could not load the history.
      </Typography>
    );
  return (
    <Stack spacing={0.5}>
      {history.data.items.map((head) => (
        <Stack key={head.id} direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
          <Mono size={12}>#{head.sequence}</Mono>
          <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
            signed {moment(head.issuedAt)} · expires {moment(head.expiresAt)} ·{' '}
            {head.releases.length} release{head.releases.length === 1 ? '' : 's'}
          </Typography>
        </Stack>
      ))}
    </Stack>
  );
}

/** What the signed head looks like, given the status the API returned. */
export function HeadSummary({ status, appId }: { status: ChannelHeadStatus; appId: string }) {
  const [showHistory, setShowHistory] = useState(false);
  const { head, freshnessMode } = status;
  // Only `enforce` narrows offers to the head (ADR 0021 as accepted).
  const narrowing = freshnessMode === 'enforce';
  const drift = head ? headDrift(head, status.permittedReleases) : null;
  return (
    <Stack spacing={1.25}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }} useFlexGap>
        <ShieldCheck size={14} color={tokens.textSecondary} />
        <Typography sx={{ fontSize: 13, fontWeight: 600 }}>Signed head</Typography>
        {head ? (
          <StatusBadge tone={FRESHNESS_TONE[head.freshness]} label={head.freshness} />
        ) : (
          <StatusBadge tone="neutral" label="none yet" />
        )}
        <StatusBadge tone={narrowing ? 'accent' : 'neutral'} label={MODE_LABEL[freshnessMode]} />
      </Stack>
      {head ? (
        <Stack direction="row" spacing={3} useFlexGap sx={{ flexWrap: 'wrap', rowGap: 1 }}>
          <Fact label="Sequence">
            <Mono size={12}>{head.sequence}</Mono>
          </Fact>
          <Fact label="Signed">{moment(head.issuedAt)}</Fact>
          <Fact label="Expires">
            {relativeTo(head.expiresAt)} · {moment(head.expiresAt)}
          </Fact>
          <Fact label={head.keyIds.length === 1 ? 'Freshness key' : 'Freshness keys'}>
            <Stack spacing={0.25}>
              {head.keyIds.map((keyId) => (
                <Mono key={keyId} size={11} color={tokens.textSecondary}>
                  {keyId}
                </Mono>
              ))}
            </Stack>
          </Fact>
          <Fact label="Lists">
            {head.releases.length === 0 ? (
              <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
                no releases
              </Typography>
            ) : (
              <Mono size={12}>{versions(head.releases)}</Mono>
            )}
          </Fact>
        </Stack>
      ) : (
        <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>
          No signed head yet. Your CI signs one with a freshness key using{' '}
          <Mono size={12}>shipmap head sign</Mono> and keeps it fresh with{' '}
          <Mono size={12}>shipmap head refresh</Mono> on a schedule. Builds that enforce freshness
          take no updates in this channel without it.
        </Typography>
      )}
      {narrowing && (!head || head.freshness === 'expired') && (
        <Warning tone="danger">
          {head
            ? 'The head expired. The server still offers only the releases it lists, and builds that enforce freshness take no updates from this channel until a new head is signed.'
            : 'The server offers nothing in this channel: in enforce mode it offers only releases a signed head lists, and there is none.'}
        </Warning>
      )}
      {!narrowing && head?.freshness === 'expired' && (
        <Warning tone="danger">
          The head expired. Builds that enforce freshness take no updates from this channel until a
          new head is signed.
        </Warning>
      )}
      {head?.freshness === 'expiring' && (
        <Warning tone="warning">
          The head expires {relativeTo(head.expiresAt)}. Check that the refresh job runs.
        </Warning>
      )}
      {drift && drift.missing.length > 0 && (
        <Warning tone="warning">
          Not in the head yet: {versions(drift.missing)}.{' '}
          {narrowing
            ? 'The server does not offer them until a new head is signed.'
            : 'Builds that enforce freshness reject them until a new head is signed.'}
        </Warning>
      )}
      {drift && drift.stale.length > 0 && (
        <Warning tone="warning">
          Listed but no longer permitted here (revoked or withdrawn): {versions(drift.stale)}. The
          server does not offer them; sign a new head to drop them.
        </Warning>
      )}
      {head && (
        <Box>
          <Link
            component="button"
            onClick={() => setShowHistory((open) => !open)}
            sx={{ fontSize: 12, color: tokens.textTertiary }}
          >
            {showHistory ? 'Hide history' : 'History'}
          </Link>
          <Collapse in={showHistory} unmountOnExit>
            <Box sx={{ pt: 1 }}>
              <HeadHistory appId={appId} slug={status.channel} />
            </Box>
          </Collapse>
        </Box>
      )}
    </Stack>
  );
}

/** The signed channel head (ADR 0021) for one channel. */
export function ChannelHeadPanel({
  appId,
  slug,
  divider = true,
}: {
  appId: string;
  slug: string;
  /** A rule above it, when it sits under the channel row in the same panel. */
  divider?: boolean;
}) {
  const status = useQuery({
    queryKey: ['channel-head', appId, slug],
    refetchInterval: 60_000,
    queryFn: ({ signal }) =>
      api.get(
        `/v1/applications/${appId}/channels/${encodeURIComponent(slug)}/head`,
        ChannelHeadStatusSchema,
        signal,
      ),
  });
  return (
    <Box sx={divider ? { borderTop: `1px solid ${tokens.border}`, pt: 1.75, mt: 1.75 } : {}}>
      {status.data ? (
        <HeadSummary status={status.data} appId={appId} />
      ) : status.isError ? (
        <Typography sx={{ fontSize: 12, color: tokens.textTertiary }}>
          Could not load the signed head.
        </Typography>
      ) : (
        <Skeleton variant="rectangular" height={36} />
      )}
    </Box>
  );
}

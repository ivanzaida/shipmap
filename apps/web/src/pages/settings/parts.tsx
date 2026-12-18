import { Box, Button, IconButton, Stack, Typography } from '@mui/material';
import { Check, Copy, Ellipsis } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { ChannelDistribution } from '@shipmap/contracts';
import { formatBps } from '../../components/status';
import { Mono } from '../../components/ui';
import { tokens } from '../../theme';
import { SectionHeading } from './SectionHeading';

export function DialogHeader({ title, summary }: { title: string; summary?: string }) {
  return (
    <Stack spacing={0.75} sx={{ px: 3.5, pt: 3, pb: 1 }}>
      <Typography sx={{ fontSize: 18, fontWeight: 600 }}>{title}</Typography>
      {summary && (
        <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>{summary}</Typography>
      )}
    </Stack>
  );
}

/** Dark code block; lines starting with # or // are comments. */
export function CodeBlock({ lines }: { lines: string[] }) {
  return (
    <Stack spacing={0.375} sx={{ bgcolor: tokens.sidebar, px: 1.75, py: 1.5, overflowX: 'auto' }}>
      {lines.map((line) => (
        <Mono
          key={line}
          size={11}
          color={line.startsWith('#') || line.startsWith('//') ? '#7E8794' : '#D5DAE1'}
        >
          <span style={{ whiteSpace: 'pre' }}>{line}</span>
        </Mono>
      ))}
    </Stack>
  );
}

/** "19:10" today, "16 Dec" otherwise. */
export const shortWhen = (value: string): string => {
  const date = new Date(value);
  return new Date().toDateString() === date.toDateString()
    ? date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};

/** "https://host/first/…": the path is treated as a secret in lists. */
export const maskUrl = (value: string): string => {
  try {
    const url = new URL(value);
    const first = url.pathname.split('/').filter(Boolean)[0];
    return `${url.origin}${first ? `/${first}/…` : '/'}`;
  } catch {
    return value;
  }
};

/** "in 42 min", "in 4 h 42 min". */
export const fromNow = (value: string): string => {
  const minutes = Math.max(0, Math.round((new Date(value).getTime() - Date.now()) / 60000));
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `in ${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
};

/** A Settings section: heading with its action, then the content. */
export function SettingsSection({
  title,
  badge,
  help,
  action,
  tone,
  children,
}: {
  title: string;
  badge?: string;
  tone?: 'danger';
  help?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Stack spacing={1.75}>
      <SectionHeading title={title} badge={badge} help={help} action={action} tone={tone} />
      {children}
    </Stack>
  );
}

/** One setting: what it is on the left, its control on the right. */
export function SettingRow({
  title,
  help,
  error,
  last = false,
  children,
}: {
  title: string;
  help: ReactNode;
  error?: ReactNode;
  last?: boolean;
  children: ReactNode;
}) {
  return (
    <Stack
      direction="row"
      useFlexGap
      sx={{
        flexWrap: 'wrap',
        columnGap: 4,
        rowGap: 1.5,
        alignItems: 'center',
        px: 3,
        pt: '18px',
        // The divider sits inside the row's height, as in the design.
        pb: last ? '18px' : '17px',
        borderBottom: last ? 0 : `1px solid ${tokens.border}`,
      }}
    >
      <Stack spacing={0.5} sx={{ flex: '0 1 440px', minWidth: 240 }}>
        <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{title}</Typography>
        <Typography sx={{ fontSize: 12, lineHeight: 1.5, color: tokens.textSecondary }}>
          {help}
        </Typography>
      </Stack>
      <Stack spacing={0.75} sx={{ flex: '1 1 300px', minWidth: 0 }}>
        <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', minHeight: 17 }}>
          {children}
        </Stack>
        {error && (
          <Typography sx={{ fontSize: 11, lineHeight: 1.45, color: tokens.danger }}>
            {error}
          </Typography>
        )}
      </Stack>
    </Stack>
  );
}

/** Fixed-layout table inside a panel, with the design's 20px side inset. */
export const settingsTableSx = {
  tableLayout: 'fixed',
  '& td:first-of-type, & th:first-of-type': { pl: '20px' },
  '& td:last-of-type, & th:last-of-type': { pr: '12px', pl: 0 },
} as const;

/** A table cell's main text and a smaller line under it. */
export function TwoLine({
  primary,
  secondary,
  secondaryColor = tokens.textTertiary,
  strong = false,
}: {
  primary: ReactNode;
  secondary?: ReactNode;
  secondaryColor?: string;
  strong?: boolean;
}) {
  return (
    <Stack spacing={0.25} sx={{ minWidth: 0 }}>
      <Typography
        component="div"
        sx={{
          fontSize: strong ? 13 : 12,
          fontWeight: strong ? 600 : 400,
          color: strong ? tokens.ink : tokens.textSecondary,
        }}
      >
        {primary}
      </Typography>
      {secondary && (
        <Typography component="div" sx={{ fontSize: 11, color: secondaryColor }}>
          {secondary}
        </Typography>
      )}
    </Stack>
  );
}

export function RowMenuButton({
  label,
  onOpen,
}: {
  label: string;
  onOpen: (anchor: HTMLElement) => void;
}) {
  return (
    <IconButton
      size="small"
      aria-label={label}
      onClick={(event) => onOpen(event.currentTarget)}
      sx={{ color: tokens.textSecondary }}
    >
      <Ellipsis size={16} />
    </IconButton>
  );
}

/** Numbered instructions, e.g. what a new member does with a token. */
export function Steps({ title, items }: { title?: string; items: ReactNode[] }) {
  return (
    <Stack spacing={1}>
      {title && (
        <Typography sx={{ fontSize: 12, fontWeight: 600, color: tokens.textSecondary }}>
          {title}
        </Typography>
      )}
      {items.map((text, index) => (
        <Stack key={index} direction="row" spacing={1.25}>
          <Box
            sx={{
              width: 20,
              height: 20,
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              border: `1px solid ${tokens.borderStrong}`,
            }}
          >
            <Mono size={11} color={tokens.textSecondary}>
              {index + 1}
            </Mono>
          </Box>
          <Typography sx={{ fontSize: 12, lineHeight: 1.5, color: tokens.textSecondary }}>
            {text}
          </Typography>
        </Stack>
      ))}
    </Stack>
  );
}

/** A value shown once, with a Copy button joined to it. */
export function SecretBox({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Stack
      direction="row"
      sx={{ border: `1px solid ${tokens.borderStrong}`, bgcolor: tokens.surfaceSunken }}
    >
      <Box sx={{ flexGrow: 1, px: 1.5, py: 1.125, minWidth: 0, wordBreak: 'break-all' }}>
        <Mono size={12}>{value}</Mono>
      </Box>
      <Button
        startIcon={<Copy />}
        onClick={() => void navigator.clipboard?.writeText(value).then(() => setCopied(true))}
        sx={{ borderLeft: `1px solid ${tokens.borderStrong}`, flexShrink: 0 }}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </Stack>
  );
}

/** A choice with a title and an explanation: a radio option or a checkbox. */
export function OptionCard({
  kind,
  checked,
  title,
  description,
  disabled = false,
  onToggle,
}: {
  kind: 'radio' | 'checkbox';
  checked: boolean;
  title: string;
  description: ReactNode;
  disabled?: boolean;
  onToggle: () => void;
}) {
  const radioOn = kind === 'radio' && checked;
  return (
    <Stack
      component="button"
      type="button"
      role={kind}
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      direction="row"
      spacing={1.25}
      sx={{
        width: '100%',
        textAlign: 'left',
        alignItems: 'flex-start',
        px: 1.5,
        py: 1.25,
        cursor: disabled ? 'default' : 'pointer',
        fontFamily: tokens.fontUi,
        border: `1px solid ${radioOn ? tokens.accent : tokens.border}`,
        bgcolor: radioOn ? tokens.accentSoft : tokens.surface,
        opacity: disabled ? 0.55 : 1,
      }}
    >
      <Box
        sx={{
          mt: '2px',
          width: 14,
          height: 14,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: kind === 'radio' ? '50%' : 0,
          border: `1px solid ${checked ? tokens.accent : tokens.borderStrong}`,
          bgcolor: kind === 'checkbox' && checked ? tokens.accent : tokens.surface,
          boxShadow: radioOn ? `inset 0 0 0 3px ${tokens.surface}` : 'none',
          ...(radioOn && { bgcolor: tokens.accent }),
        }}
      >
        {kind === 'checkbox' && checked && <Check size={10} color="#FFFFFF" strokeWidth={3} />}
      </Box>
      <Stack spacing={0.25} sx={{ minWidth: 0 }}>
        <Typography
          sx={{
            fontSize: kind === 'radio' ? 13 : 12,
            fontWeight: kind === 'radio' ? 600 : 500,
            color: radioOn ? tokens.accent : tokens.ink,
          }}
        >
          {title}
        </Typography>
        <Typography sx={{ fontSize: 11, lineHeight: 1.45, color: tokens.textSecondary }}>
          {description}
        </Typography>
      </Stack>
    </Stack>
  );
}

const DAY = 86_400_000;

/** Whole days from now until `value`, rounded up; negative once it passed. */
export const daysUntil = (value: string): number =>
  Math.ceil((new Date(value).getTime() - Date.now()) / DAY);

/** "16 Dec" */
export const dayMonth = (value: string): string =>
  new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

/** "16 Dec, 13:08" */
export const dayMonthTime = (value: string): string =>
  `${dayMonth(value)}, ${new Date(value).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  })}`;

/** What a channel offers now: its active rollout, its baseline, or nothing. */
export function offering(distribution: ChannelDistribution | undefined): {
  primary: string;
  secondary: string;
} {
  if (!distribution) {
    return { primary: '…', secondary: '' };
  }
  const { baseline, activeRollout } = distribution;
  if (activeRollout) {
    const paused = activeRollout.status === 'paused' ? ' · paused' : '';
    return {
      primary: `Rollout of ${activeRollout.version} · ${formatBps(activeRollout.percentageBps)}${paused}`,
      secondary: baseline ? `others get baseline ${baseline.version}` : 'no baseline yet',
    };
  }
  if (baseline) {
    return { primary: `Baseline ${baseline.version}`, secondary: 'no rollout in progress' };
  }
  return { primary: 'Nothing', secondary: 'installations here are not offered updates' };
}

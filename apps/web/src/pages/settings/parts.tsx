import { Stack, Typography } from '@mui/material';
import { Mono } from '../../components/ui';
import { tokens } from '../../theme';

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

import {
  Box,
  IconButton,
  Stack,
  TextField,
  Tooltip,
  Typography,
  type SxProps,
  type TextFieldProps,
  type Theme,
} from '@mui/material';
import { Check, Copy } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { tokens } from '../theme';

/** Header strip of every page: breadcrumb, title and the page's actions. */
export function PageHeader({
  breadcrumb,
  title,
  actions,
  children,
}: {
  breadcrumb: string;
  title: string;
  actions?: ReactNode;
  /** Content under the title row, e.g. Settings tabs. */
  children?: ReactNode;
}) {
  return (
    <Box
      component="header"
      sx={{
        bgcolor: tokens.surface,
        borderBottom: `1px solid ${tokens.border}`,
        px: 5,
        pt: 3,
        pb: children ? 0 : '23px',
      }}
    >
      <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <Stack spacing={0.5}>
          <Typography sx={{ fontSize: 12, lineHeight: '16px', color: tokens.textTertiary }}>
            {breadcrumb}
          </Typography>
          <Typography component="h1" sx={{ fontSize: 24, fontWeight: 600, lineHeight: '31px' }}>
            {title}
          </Typography>
        </Stack>
        {actions && (
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            {actions}
          </Stack>
        )}
      </Stack>
      {children && <Box sx={{ mt: '18px', mb: '-1px' }}>{children}</Box>}
    </Box>
  );
}

/** Page content; `gap` is the vertical spacing between sections, in px. */
export function PageBody({ children, gap = 24 }: { children: ReactNode; gap?: number }) {
  return (
    <Stack spacing={`${gap}px`} sx={{ px: 5, py: 3.5 }}>
      {children}
    </Stack>
  );
}

/** White bordered surface used for every panel and table. */
export function Panel({
  children,
  sx,
  padded = false,
}: {
  children: ReactNode;
  sx?: SxProps<Theme>;
  padded?: boolean;
}) {
  return (
    <Box
      sx={[
        {
          bgcolor: tokens.surface,
          border: `1px solid ${tokens.border}`,
          minWidth: 0,
          overflowX: 'auto',
        },
        padded && { px: 3.5, py: 3 },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {children}
    </Box>
  );
}

export function PanelHeading({
  title,
  subtitle,
  right,
  size = 15,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  right?: ReactNode;
  size?: number;
}) {
  return (
    <Stack
      direction="row"
      spacing={2}
      sx={{ justifyContent: 'space-between', alignItems: 'flex-end' }}
    >
      <Stack spacing={0.5} sx={{ minWidth: 0 }}>
        <Typography sx={{ fontSize: size, fontWeight: 600 }}>{title}</Typography>
        {subtitle && (
          <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>{subtitle}</Typography>
        )}
      </Stack>
      {right}
    </Stack>
  );
}

export type Tone = 'success' | 'danger' | 'warning' | 'accent' | 'neutral';

const TONES: Record<Tone, { fg: string; bg: string }> = {
  success: { fg: tokens.success, bg: tokens.successSoft },
  danger: { fg: tokens.danger, bg: tokens.dangerSoft },
  warning: { fg: tokens.warning, bg: tokens.warningSoft },
  accent: { fg: tokens.accent, bg: tokens.accentSoft },
  neutral: { fg: tokens.textSecondary, bg: tokens.surfaceSunken },
};

/** Status badge: a dot and a label on a soft tint. */
export function StatusBadge({ tone, label }: { tone: Tone; label: string }) {
  const color = TONES[tone];
  return (
    <Box
      component="span"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.75,
        px: 1,
        py: '3px',
        bgcolor: color.bg,
        color: color.fg,
        fontSize: 12,
        fontWeight: 500,
        lineHeight: '16px',
        whiteSpace: 'nowrap',
      }}
    >
      <Box
        component="span"
        sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: color.fg, flexShrink: 0 }}
      />
      {label}
    </Box>
  );
}

/** Monospaced data text (versions, ids, counts). */
export function Mono({
  children,
  size = 12,
  color = tokens.ink,
  weight = 400,
}: {
  children: ReactNode;
  size?: number;
  color?: string;
  weight?: number;
}) {
  return (
    <Box
      component="span"
      sx={{ fontFamily: tokens.fontData, fontSize: size, color, fontWeight: weight }}
    >
      {children}
    </Box>
  );
}

/** A text field with its label above the input, as in the design. */
export function Field({
  label,
  help,
  error,
  ...props
}: Omit<TextFieldProps, 'label' | 'helperText' | 'error'> & {
  label: string;
  help?: ReactNode;
  error?: string | null;
}) {
  const id = useId();
  return (
    <Stack spacing={0.75} sx={{ width: props.fullWidth === false ? undefined : '100%' }}>
      <Typography
        component="label"
        htmlFor={id}
        sx={{ fontSize: 12, fontWeight: 500, color: tokens.textSecondary }}
      >
        {label}
      </Typography>
      <TextField id={id} size="small" fullWidth hiddenLabel error={Boolean(error)} {...props} />
      {(error || help) && (
        <Typography
          sx={{
            fontSize: 11,
            lineHeight: 1.45,
            color: error ? tokens.danger : tokens.textTertiary,
          }}
        >
          {error ?? help}
        </Typography>
      )}
    </Stack>
  );
}

/** Joined buttons for choosing one value, e.g. the metrics window. */
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  label,
}: {
  options: { value: T; label: string; disabled?: boolean }[];
  value: T;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <Stack
      direction="row"
      role="radiogroup"
      aria-label={label}
      sx={{ border: `1px solid ${tokens.borderStrong}`, bgcolor: tokens.surface }}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Box
            key={String(option.value)}
            component="button"
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={option.disabled}
            onClick={() => onChange(option.value)}
            sx={{
              border: 0,
              cursor: 'pointer',
              '&:disabled': { cursor: 'default', color: tokens.borderStrong },
              px: 1.75,
              py: '6px',
              lineHeight: '16px',
              fontFamily: tokens.fontUi,
              fontSize: 12,
              fontWeight: 500,
              bgcolor: selected ? tokens.ink : tokens.surface,
              color: selected ? '#FFFFFF' : tokens.textSecondary,
            }}
          >
            {option.label}
          </Box>
        );
      })}
    </Stack>
  );
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Tooltip title={copied ? 'Copied' : label}>
      <IconButton
        size="small"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
        sx={{ color: tokens.textTertiary, p: 0.5 }}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </IconButton>
    </Tooltip>
  );
}

/** Small uppercase section label inside panels and menus. */
export function Eyebrow({ children }: { children: ReactNode }) {
  return (
    <Typography
      sx={{
        fontSize: 11,
        fontWeight: 600,
        letterSpacing: 0.3,
        color: tokens.textTertiary,
        textTransform: 'uppercase',
      }}
    >
      {children}
    </Typography>
  );
}

/** Tinted note row, e.g. "Also creates a public stable channel". */
export function Note({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <Stack
      direction="row"
      spacing={1.25}
      sx={{ alignItems: 'center', px: 1.5, py: 1.25, bgcolor: tokens.surfaceSunken }}
    >
      {icon && <Box sx={{ color: tokens.textSecondary, display: 'flex' }}>{icon}</Box>}
      <Typography sx={{ fontSize: 12, color: tokens.textSecondary }}>{children}</Typography>
    </Stack>
  );
}

export const formatDay = (value: string | null): string =>
  value
    ? new Date(value).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
    : '—';

export const formatCount = (value: number): string => value.toLocaleString('en-US');

export const initials = (text: string): string => {
  const words = text
    .replace(/[@._-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const letters =
    words.length > 1 ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}` : text.slice(0, 2);
  return letters.toUpperCase();
};

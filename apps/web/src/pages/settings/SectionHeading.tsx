import { Box, Stack, Typography } from '@mui/material';
import type { ReactNode } from 'react';
import { tokens } from '../../theme';

/** Title, help text and the primary action of a Settings section. */
export function SectionHeading({
  title,
  badge,
  help,
  action,
  tone,
}: {
  title: string;
  /** `danger` for the Danger zone. */
  tone?: 'danger';
  /** A small label beside the title, e.g. who the section is for. */
  badge?: string;
  help?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <Stack
      direction="row"
      spacing={3}
      sx={{ justifyContent: 'space-between', alignItems: 'flex-end' }}
    >
      <Stack spacing={0.5} sx={{ maxWidth: 720, flex: 1, minWidth: 0 }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <Typography
            sx={{
              fontSize: 16,
              fontWeight: 600,
              color: tone === 'danger' ? tokens.danger : undefined,
            }}
          >
            {title}
          </Typography>
          {badge && (
            <Box
              component="span"
              sx={{
                px: 0.875,
                py: 0.25,
                fontSize: 11,
                fontWeight: 500,
                color: tokens.textSecondary,
                bgcolor: tokens.surfaceSunken,
                border: `1px solid ${tokens.border}`,
              }}
            >
              {badge}
            </Box>
          )}
        </Stack>
        {help && (
          <Typography sx={{ fontSize: 12, color: tokens.textSecondary, lineHeight: 1.5 }}>
            {help}
          </Typography>
        )}
      </Stack>
      {action && <Box sx={{ flexShrink: 0 }}>{action}</Box>}
    </Stack>
  );
}

import { Box, Stack, Typography } from '@mui/material';
import type { ReactNode } from 'react';
import { tokens } from '../../theme';

/** Title, help text and the primary action of a Settings section. */
export function SectionHeading({
  title,
  help,
  action,
}: {
  title: string;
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
        <Typography sx={{ fontSize: 16, fontWeight: 600 }}>{title}</Typography>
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

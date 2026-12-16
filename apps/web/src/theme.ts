import '@fontsource/geist-sans/400.css';
import '@fontsource/geist-sans/500.css';
import '@fontsource/geist-sans/600.css';
import '@fontsource/geist-mono/400.css';
import '@fontsource/geist-mono/500.css';
import { createTheme } from '@mui/material';

/** Design tokens from design/design.pen (variables). */
export const tokens = {
  bg: '#F3F4F6',
  surface: '#FFFFFF',
  surfaceSunken: '#EDEFF2',
  surfaceHeader: '#FAFBFC',
  ink: '#0E1116',
  textSecondary: '#545C68',
  textTertiary: '#858C97',
  border: '#E1E4E8',
  borderStrong: '#C5CBD3',
  sidebar: '#0E1116',
  sidebarRaised: '#1A1F27',
  sidebarLine: '#2A313C',
  sidebarText: '#9AA2AE',
  accent: '#1D63D8',
  accentSoft: '#E6EEFB',
  success: '#16784A',
  successSoft: '#E3F3EA',
  warning: '#9A6200',
  warningSoft: '#FBF0D9',
  danger: '#B8322A',
  dangerSoft: '#FAE7E5',
  scrim: 'rgba(14, 17, 22, 0.45)',
  fontUi: "'Geist Sans', system-ui, -apple-system, 'Segoe UI', sans-serif",
  fontData: "'Geist Mono', ui-monospace, 'Cascadia Mono', Consolas, monospace",
} as const;

export const theme = createTheme({
  shape: { borderRadius: 0 },
  palette: {
    primary: { main: tokens.accent, contrastText: '#FFFFFF' },
    error: { main: tokens.danger },
    warning: { main: tokens.warning },
    success: { main: tokens.success },
    text: { primary: tokens.ink, secondary: tokens.textSecondary, disabled: tokens.textTertiary },
    divider: tokens.border,
    background: { default: tokens.bg, paper: tokens.surface },
  },
  typography: {
    fontFamily: tokens.fontUi,
    fontSize: 13,
    body1: { fontSize: 13, lineHeight: 1.3 },
    body2: { fontSize: 12, lineHeight: 1.3 },
    caption: { fontSize: 11, lineHeight: 1.3 },
    button: { fontSize: 13, fontWeight: 500, textTransform: 'none' },
  },
  components: {
    MuiCssBaseline: {
      styleOverrides: {
        body: { backgroundColor: tokens.bg, lineHeight: 1.3 },
        code: { fontFamily: tokens.fontData, fontSize: '0.95em' },
      },
    },
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: {
        root: {
          borderRadius: 0,
          padding: '8px 14px',
          lineHeight: '17px',
          minWidth: 0,
          whiteSpace: 'nowrap',
        },
        sizeSmall: { padding: '5px 10px', fontSize: 12, lineHeight: '16px' },
        outlined: {
          padding: '7px 13px',
          borderColor: tokens.borderStrong,
          color: tokens.ink,
          backgroundColor: tokens.surface,
          '&:hover': { borderColor: tokens.textTertiary, backgroundColor: tokens.surfaceHeader },
        },
        startIcon: { marginRight: 8, '& svg': { width: 14, height: 14 } },
      },
    },
    MuiPaper: { styleOverrides: { root: { borderRadius: 0, backgroundImage: 'none' } } },
    MuiDialog: {
      styleOverrides: {
        paper: { borderRadius: 0, boxShadow: '0 20px 60px rgba(14,17,22,0.25)' },
      },
    },
    MuiBackdrop: {
      styleOverrides: {
        root: { '&:not(.MuiBackdrop-invisible)': { backgroundColor: tokens.scrim } },
      },
    },
    MuiDialogTitle: {
      styleOverrides: { root: { fontSize: 18, fontWeight: 600, padding: '24px 28px 8px' } },
    },
    MuiDialogContent: { styleOverrides: { root: { padding: '8px 28px 20px' } } },
    MuiDialogActions: {
      styleOverrides: {
        root: {
          padding: '16px 28px',
          backgroundColor: tokens.surfaceHeader,
          borderTop: `1px solid ${tokens.border}`,
          gap: 8,
          '& > :not(style) ~ :not(style)': { marginLeft: 0 },
        },
      },
    },
    MuiOutlinedInput: {
      styleOverrides: {
        root: {
          borderRadius: 0,
          backgroundColor: tokens.surface,
          fontSize: 13,
          '& .MuiOutlinedInput-notchedOutline': { borderColor: tokens.borderStrong },
        },
        input: { padding: '9px 12px', height: 17, lineHeight: '17px' },
        inputSizeSmall: { padding: '9px 12px' },
      },
    },
    MuiTableCell: {
      styleOverrides: {
        root: {
          borderColor: tokens.border,
          fontSize: 13,
          lineHeight: '17px',
          padding: '10px 16px',
          '&:first-of-type': { paddingLeft: 24 },
          '&:last-of-type': { paddingRight: 24 },
        },
        head: {
          backgroundColor: tokens.surfaceHeader,
          color: tokens.textTertiary,
          fontSize: 11,
          fontWeight: 600,
          letterSpacing: 0.2,
          textTransform: 'uppercase',
          lineHeight: '14px',
          paddingTop: 11,
          paddingBottom: 11,
          whiteSpace: 'nowrap',
        },
        sizeSmall: { paddingTop: 10, paddingBottom: 10 },
      },
    },
    MuiTableRow: { styleOverrides: { root: { '&:last-child td': { borderBottom: 0 } } } },
    MuiMenu: {
      styleOverrides: {
        paper: { borderRadius: 0, border: `1px solid ${tokens.border}` },
        list: { paddingTop: 0, paddingBottom: 0 },
      },
    },
    MuiMenuItem: { styleOverrides: { root: { fontSize: 13, minHeight: 33 } } },
    MuiTab: {
      styleOverrides: {
        root: {
          textTransform: 'none',
          fontSize: 13,
          fontWeight: 500,
          lineHeight: '17px',
          minHeight: 29,
          minWidth: 0,
          padding: '0 0 12px',
          marginRight: 24,
          color: tokens.textSecondary,
          '&.Mui-selected': { color: tokens.ink, fontWeight: 600 },
        },
      },
    },
    MuiTabs: {
      styleOverrides: {
        root: { minHeight: 29 },
        indicator: { backgroundColor: tokens.accent, height: 2 },
      },
    },
    MuiAlert: { styleOverrides: { root: { borderRadius: 0, fontSize: 12 } } },
    // Design switch: square 32×18 track, round white knob.
    MuiSwitch: {
      styleOverrides: {
        root: {
          width: 32,
          height: 18,
          padding: 0,
          overflow: 'visible',
          '& .MuiSwitch-switchBase': {
            padding: 2,
            color: '#FFFFFF',
            '&.Mui-checked': {
              transform: 'translateX(14px)',
              color: '#FFFFFF',
              '& + .MuiSwitch-track': { backgroundColor: tokens.accent, opacity: 1 },
            },
            '&.Mui-disabled + .MuiSwitch-track': { opacity: 0.45 },
            '&.Mui-disabled .MuiSwitch-thumb': { color: '#FFFFFF' },
            '&.Mui-focusVisible + .MuiSwitch-track': {
              outline: `2px solid ${tokens.accentSoft}`,
              outlineOffset: 1,
            },
          },
          '& .MuiSwitch-thumb': { width: 14, height: 14, boxShadow: 'none' },
          '& .MuiSwitch-track': {
            borderRadius: 0,
            backgroundColor: tokens.borderStrong,
            opacity: 1,
            transition: 'background-color 150ms',
          },
        },
      },
    },
    MuiTooltip: { styleOverrides: { tooltip: { borderRadius: 0, fontSize: 11 } } },
  },
});

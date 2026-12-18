import { Box, ButtonBase, Divider, Menu, MenuItem, Stack, Typography } from '@mui/material';
import type { Application, MeResponse, RoleName } from '@shipmap/contracts';
import {
  Check,
  ChevronDown,
  ChevronsUpDown,
  GitBranch,
  KeyRound,
  LayoutDashboard,
  LayoutGrid,
  LogOut,
  Monitor,
  Package,
  Plus,
  Route,
  ScrollText,
  Settings,
  ShieldCheck,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { tokens } from '../theme';
import { initials } from './ui';

export type PageName =
  'applications' | 'overview' | 'releases' | 'channels' | 'installations' | 'audit' | 'settings';

export const APP_PAGES: { page: PageName; label: string; icon: LucideIcon }[] = [
  { page: 'overview', label: 'Overview', icon: LayoutDashboard },
  { page: 'releases', label: 'Releases', icon: Package },
  { page: 'channels', label: 'Channels', icon: GitBranch },
  { page: 'installations', label: 'Installations', icon: Monitor },
  { page: 'audit', label: 'Audit log', icon: ScrollText },
  { page: 'settings', label: 'Settings', icon: Settings },
];

function NavItem({
  icon: Icon,
  label,
  active,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <ButtonBase
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      sx={{
        justifyContent: 'flex-start',
        gap: 1.25,
        px: 1.5,
        py: 1,
        lineHeight: '17px',
        width: '100%',
        color: active ? '#FFFFFF' : tokens.sidebarText,
        bgcolor: active ? tokens.sidebarRaised : 'transparent',
        fontFamily: tokens.fontUi,
        fontSize: 13,
        fontWeight: 500,
        '&:hover': { color: '#FFFFFF' },
      }}
    >
      <Icon size={16} />
      {label}
    </ButtonBase>
  );
}

function MenuHeader({ children }: { children: ReactNode }) {
  return (
    <Typography
      sx={{
        px: 1.5,
        pt: 1.25,
        pb: 0.75,
        fontSize: 10,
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

function ChoiceItem({
  label,
  meta,
  selected,
  onClick,
}: {
  label: string;
  meta: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <MenuItem
      selected={selected}
      onClick={onClick}
      sx={{
        gap: 1,
        '&.Mui-selected': { bgcolor: tokens.accentSoft },
        '&.Mui-selected:hover': { bgcolor: tokens.accentSoft },
      }}
    >
      <Typography
        sx={{
          fontSize: 13,
          fontWeight: selected ? 600 : 400,
          color: selected ? tokens.accent : tokens.ink,
          flexGrow: 1,
        }}
      >
        {label}
      </Typography>
      <Typography sx={{ fontSize: 11, color: tokens.textTertiary }}>{meta}</Typography>
      <Box sx={{ width: 14, display: 'flex', color: tokens.accent }}>
        {selected && <Check size={14} />}
      </Box>
    </MenuItem>
  );
}

function ActionItem({
  icon: Icon,
  label,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
}) {
  return (
    <MenuItem onClick={onClick} sx={{ gap: 1, color: tokens.textSecondary }}>
      <Icon size={14} />
      <Typography sx={{ fontSize: 13 }}>{label}</Typography>
    </MenuItem>
  );
}

const menuPaper = { paper: { sx: { width: 236, mt: 0.5 } } } as const;

export function Sidebar({
  me,
  orgId,
  role,
  applications,
  appId,
  page,
  visiblePages,
  canCreateApplication,
  onPage,
  onOrganization,
  onApplication,
  onNewOrganization,
  onNewApplication,
  onAccount,
  onChangePassword,
  onSignOut,
  instancePage,
  onAdministration,
}: {
  me: MeResponse;
  orgId: string | null;
  role: RoleName | null;
  applications: Application[];
  appId: string | null;
  page: PageName;
  visiblePages: PageName[];
  canCreateApplication: boolean;
  onPage: (page: PageName) => void;
  onOrganization: (id: string) => void;
  onApplication: (id: string) => void;
  onNewOrganization: () => void;
  onNewApplication: () => void;
  onAccount: () => void;
  onChangePassword: () => void;
  onSignOut: () => void;
  /** The instance page on screen (ADR 0018), which outranks `page`. */
  instancePage: 'admin' | 'account' | null;
  /** Shown only to instance administrators. */
  onAdministration: (() => void) | null;
}) {
  const [orgMenu, setOrgMenu] = useState<HTMLElement | null>(null);
  const [appMenu, setAppMenu] = useState<HTMLElement | null>(null);
  const [accountMenu, setAccountMenu] = useState<HTMLElement | null>(null);
  const membership = me.memberships.find((m) => m.organizationId === orgId);
  const application = applications.find((app) => app.id === appId);

  return (
    <Box
      component="nav"
      aria-label="Main"
      sx={{
        width: 240,
        flexShrink: 0,
        bgcolor: tokens.sidebar,
        px: 2,
        py: 2.5,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        position: 'sticky',
        top: 0,
        height: '100vh',
        overflowY: 'auto',
      }}
    >
      <Stack spacing={2}>
        <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', px: 0.5 }}>
          <Route size={18} color="#FFFFFF" />
          <Typography sx={{ color: '#FFFFFF', fontSize: 16, fontWeight: 600, letterSpacing: -0.2 }}>
            Shipmap
          </Typography>
          <Typography sx={{ color: '#3A414C', fontSize: 14 }}>/</Typography>
          <ButtonBase
            onClick={(event) => setOrgMenu(event.currentTarget)}
            aria-label="Switch organization"
            sx={{
              gap: 0.5,
              px: 0.75,
              py: '3px',
              color: tokens.sidebarText,
              fontFamily: tokens.fontUi,
              fontSize: 13,
              minWidth: 0,
              '&:hover': { color: '#FFFFFF' },
            }}
          >
            <Box
              component="span"
              sx={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                maxWidth: 110,
              }}
            >
              {membership?.organizationName ?? 'Organization'}
            </Box>
            <ChevronDown size={12} />
          </ButtonBase>
        </Stack>

        <Stack spacing={0.25}>
          <NavItem
            icon={LayoutGrid}
            label="Applications"
            active={instancePage === null && page === 'applications'}
            onClick={() => onPage('applications')}
          />
          {onAdministration && (
            <NavItem
              icon={ShieldCheck}
              label="Administration"
              active={instancePage === 'admin'}
              onClick={onAdministration}
            />
          )}
        </Stack>

        {application && (
          <Stack spacing={0.75}>
            <ButtonBase
              onClick={(event) => setAppMenu(event.currentTarget)}
              aria-label="Switch application"
              sx={{
                justifyContent: 'space-between',
                px: 1.5,
                py: 1,
                lineHeight: '17px',
                bgcolor: tokens.sidebarRaised,
                border: `1px solid ${tokens.sidebarLine}`,
                color: '#FFFFFF',
                fontFamily: tokens.fontUi,
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              <Box
                component="span"
                sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                {application.name}
              </Box>
              <ChevronsUpDown size={14} color={tokens.sidebarText} />
            </ButtonBase>
            <Stack spacing={0.25} sx={{ pl: 1.25, borderLeft: `1px solid ${tokens.sidebarLine}` }}>
              {APP_PAGES.filter((item) => visiblePages.includes(item.page)).map((item) => (
                <NavItem
                  key={item.page}
                  icon={item.icon}
                  label={item.label}
                  active={instancePage === null && page === item.page}
                  onClick={() => onPage(item.page)}
                />
              ))}
            </Stack>
          </Stack>
        )}
      </Stack>

      <ButtonBase
        onClick={(event) => setAccountMenu(event.currentTarget)}
        aria-label="Account"
        sx={{
          justifyContent: 'flex-start',
          gap: 1.25,
          px: 0.5,
          py: 1.25,
          mt: 3,
          borderTop: `1px solid ${tokens.sidebarRaised}`,
          textAlign: 'left',
          bgcolor: instancePage === 'account' ? tokens.sidebarRaised : 'transparent',
        }}
      >
        <Box
          sx={{
            width: 28,
            height: 28,
            flexShrink: 0,
            bgcolor: '#2A3140',
            color: '#FFFFFF',
            fontSize: 11,
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {initials(me.user.displayName || me.user.email)}
        </Box>
        <Stack sx={{ minWidth: 0 }}>
          <Typography
            sx={{
              color: '#FFFFFF',
              fontSize: 12,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {me.user.email}
          </Typography>
          <Typography sx={{ color: tokens.sidebarText, fontSize: 11, textTransform: 'capitalize' }}>
            {role ?? 'No role'}
          </Typography>
        </Stack>
      </ButtonBase>

      <Menu
        anchorEl={orgMenu}
        open={orgMenu !== null}
        onClose={() => setOrgMenu(null)}
        slotProps={menuPaper}
      >
        <MenuHeader>Organizations</MenuHeader>
        {me.memberships.map((m) => (
          <ChoiceItem
            key={m.organizationId}
            label={m.organizationName}
            meta={m.role}
            selected={m.organizationId === orgId}
            onClick={() => {
              setOrgMenu(null);
              onOrganization(m.organizationId);
            }}
          />
        ))}
        <Divider sx={{ my: 0.5 }} />
        <ActionItem
          icon={Plus}
          label="New organization"
          onClick={() => {
            setOrgMenu(null);
            onNewOrganization();
          }}
        />
      </Menu>

      <Menu
        anchorEl={appMenu}
        open={appMenu !== null}
        onClose={() => setAppMenu(null)}
        slotProps={menuPaper}
      >
        <MenuHeader>{membership?.organizationName ?? 'Applications'}</MenuHeader>
        {applications.map((app) => (
          <ChoiceItem
            key={app.id}
            label={app.name}
            meta={app.slug}
            selected={app.id === appId}
            onClick={() => {
              setAppMenu(null);
              onApplication(app.id);
            }}
          />
        ))}
        <Divider sx={{ my: 0.5 }} />
        <ActionItem
          icon={LayoutGrid}
          label="All applications"
          onClick={() => {
            setAppMenu(null);
            onPage('applications');
          }}
        />
        {canCreateApplication && (
          <ActionItem
            icon={Plus}
            label="New application"
            onClick={() => {
              setAppMenu(null);
              onNewApplication();
            }}
          />
        )}
      </Menu>

      <Menu
        anchorEl={accountMenu}
        open={accountMenu !== null}
        onClose={() => setAccountMenu(null)}
        anchorOrigin={{ vertical: 'top', horizontal: 'left' }}
        transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        slotProps={{ paper: { sx: { width: 208 } } }}
      >
        <ActionItem
          icon={UserRound}
          label="Your account"
          onClick={() => {
            setAccountMenu(null);
            onAccount();
          }}
        />
        <ActionItem
          icon={KeyRound}
          label="Change password…"
          onClick={() => {
            setAccountMenu(null);
            onChangePassword();
          }}
        />
        <Divider sx={{ my: 0.5 }} />
        <ActionItem
          icon={LogOut}
          label="Sign out"
          onClick={() => {
            setAccountMenu(null);
            onSignOut();
          }}
        />
      </Menu>
    </Box>
  );
}

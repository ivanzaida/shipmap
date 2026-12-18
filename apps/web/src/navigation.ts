import type { PageName } from './components/Sidebar';
import type { SettingsTab } from './pages/SettingsPage';

/**
 * Dashboard addresses: `/<org>/<app>/<page>`, with `settings/<tab>` for a
 * Settings tab. Links in alert emails open them; the dashboard keeps the
 * address in step with what it shows so a reload stays put. Anything after a
 * page (a channel slug or release ID from an email) only picks the page.
 */
export interface DashboardTarget {
  org: string;
  app: string | null;
  page: PageName;
  tab: SettingsTab | null;
}

const APP_PAGES: readonly PageName[] = [
  'overview',
  'releases',
  'channels',
  'installations',
  'audit',
  'settings',
];
const TABS: readonly SettingsTab[] = [
  'general',
  'channels',
  'members',
  'api-keys',
  'signing-keys',
  'integrations',
  'notifications',
];

const pageOf = (value: string | undefined): PageName | null =>
  APP_PAGES.find((page) => page === value) ?? null;
const tabOf = (value: string | undefined): SettingsTab | null =>
  TABS.find((tab) => tab === value) ?? null;

function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Pages of the instance rather than an organization: Administration for
 * instance administrators and Your account for everyone. They live under
 * `/-/`, which no organization slug can start with.
 */
export type InstancePage = 'admin' | 'account';
export const INSTANCE_PATHS: Record<InstancePage, string> = {
  admin: '/-/admin/users',
  account: '/-/account',
};

export function instancePageOf(pathname: string): InstancePage | null {
  if (pathname.startsWith('/-/admin')) return 'admin';
  if (pathname.startsWith('/-/account')) return 'account';
  return null;
}

export function parseDashboardPath(pathname: string): DashboardTarget | null {
  const segments = pathname.split('/').filter((segment) => segment !== '');
  if (segments[0] === '-') {
    return null;
  }
  const [orgSegment, appSegment, pageSegment, rest] = segments;
  const org = orgSegment ? decode(orgSegment) : null;
  if (!org) {
    return null;
  }
  const app = appSegment ? decode(appSegment) : null;
  if (!app) {
    return { org, app: null, page: 'applications', tab: null };
  }
  const page = pageSegment ? pageOf(pageSegment) : 'overview';
  if (!page) {
    return { org, app, page: 'overview', tab: null };
  }
  return { org, app, page, tab: page === 'settings' ? (tabOf(rest) ?? 'general') : null };
}

export function dashboardPath(
  org: string,
  app: string | null,
  page: PageName,
  tab: SettingsTab,
): string {
  const base = `/${encodeURIComponent(org)}`;
  if (!app || page === 'applications') {
    return base;
  }
  const appPath = `${base}/${encodeURIComponent(app)}`;
  if (page === 'overview') {
    return appPath;
  }
  return page === 'settings' ? `${appPath}/settings/${tab}` : `${appPath}/${page}`;
}

/** The signed-out pages and the paths that open them (email links use the last two). */
export type AuthRoute = 'sign-in' | 'forgot' | 'reset' | 'activate';
export const AUTH_PATHS: Record<AuthRoute, string> = {
  'sign-in': '/',
  forgot: '/forgot-password',
  reset: '/reset-password',
  activate: '/activate',
};

const AUTH_ROUTES: readonly AuthRoute[] = ['sign-in', 'forgot', 'reset', 'activate'];

export function authRouteOf(pathname: string): AuthRoute | null {
  return AUTH_ROUTES.find((route) => AUTH_PATHS[route] === pathname) ?? null;
}

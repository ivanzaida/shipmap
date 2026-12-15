import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api/client';

type Status = 'restoring' | 'signed-out' | 'signed-in';

interface Session {
  status: Status;
  login(email: string, password: string): Promise<void>;
  logout(): Promise<void>;
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<Status>(api.hasRefreshToken ? 'restoring' : 'signed-out');

  useEffect(() => {
    const unsubscribe = api.onSessionChange((signedIn) => {
      setStatus(signedIn ? 'signed-in' : 'signed-out');
      if (!signedIn) {
        queryClient.clear();
      }
    });
    if (api.hasRefreshToken) {
      void api.restore().then((ok) => setStatus(ok ? 'signed-in' : 'signed-out'));
    }
    return unsubscribe;
  }, [queryClient]);

  const value = useMemo<Session>(
    () => ({
      status,
      login: (email, password) => api.login(email, password),
      logout: async () => {
        await api.logout();
        queryClient.clear();
        setStatus('signed-out');
      },
    }),
    [status, queryClient],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) {
    throw new Error('useSession must be used inside SessionProvider');
  }
  return session;
}

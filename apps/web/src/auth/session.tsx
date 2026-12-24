import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api } from '../api/client';
import { dropUnsavedExceptOf } from '../notes/unsaved';

type Status = 'restoring' | 'signed-out' | 'signed-in';

interface Session {
  status: Status;
  /**
   * True when the session stopped working without Sign out (expired, revoked
   * elsewhere, or not restorable on reload); the sign-in page says so once.
   */
  ended: boolean;
  dismissEnded(): void;
  login(email: string, password: string): Promise<void>;
  logout(): Promise<void>;
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<Status>(api.hasRefreshToken ? 'restoring' : 'signed-out');
  const [ended, setEnded] = useState(false);
  const signingOut = useRef(false);

  useEffect(() => {
    const unsubscribe = api.onSessionChange((signedIn) => {
      setStatus(signedIn ? 'signed-in' : 'signed-out');
      if (signedIn) {
        setEnded(false);
      } else {
        queryClient.clear();
        if (!signingOut.current) {
          setEnded(true);
        }
      }
    });
    if (api.hasRefreshToken) {
      void api.restore().then((ok) => {
        setStatus(ok ? 'signed-in' : 'signed-out');
        if (!ok) {
          setEnded(true);
        }
      });
    }
    return unsubscribe;
  }, [queryClient]);

  const value = useMemo<Session>(
    () => ({
      status,
      ended,
      dismissEnded: () => setEnded(false),
      login: (email, password) => api.login(email, password),
      logout: async () => {
        signingOut.current = true;
        try {
          await api.logout();
        } finally {
          signingOut.current = false;
        }
        queryClient.clear();
        dropUnsavedExceptOf(null);
        setEnded(false);
        setStatus('signed-out');
      },
    }),
    [status, ended, queryClient],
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

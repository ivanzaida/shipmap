import { Box, Snackbar, Typography } from '@mui/material';
import { Check, TriangleAlert } from 'lucide-react';
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { tokens } from '../theme';

export type ToastTone = 'success' | 'warning';

const ToastContext = createContext<(message: string, tone?: ToastTone) => void>(() => undefined);

/** Dark confirmation toast, as in the design ("Application created…"). */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState<string | null>(null);
  const [tone, setTone] = useState<ToastTone>('success');
  const [key, setKey] = useState(0);
  const show = useCallback((text: string, nextTone: ToastTone = 'success') => {
    setMessage(text);
    setTone(nextTone);
    setKey((value) => value + 1);
  }, []);
  return (
    <ToastContext.Provider value={show}>
      {children}
      <Snackbar
        key={key}
        open={message !== null}
        autoHideDuration={5000}
        onClose={() => setMessage(null)}
        anchorOrigin={{ vertical: 'top', horizontal: 'right' }}
      >
        <Box
          role="status"
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1.25,
            px: 1.75,
            py: 1.125,
            bgcolor: tokens.ink,
            color: '#FFFFFF',
          }}
        >
          {tone === 'warning' ? (
            <TriangleAlert size={14} color="#F2C46D" />
          ) : (
            <Check size={14} color="#7FD3A6" />
          )}
          <Typography sx={{ fontSize: 12 }}>{message}</Typography>
        </Box>
      </Snackbar>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

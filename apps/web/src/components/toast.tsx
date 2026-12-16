import { Box, Snackbar, Typography } from '@mui/material';
import { Check } from 'lucide-react';
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { tokens } from '../theme';

const ToastContext = createContext<(message: string) => void>(() => undefined);

/** Dark confirmation toast, as in the design ("Application created…"). */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState<string | null>(null);
  const [key, setKey] = useState(0);
  const show = useCallback((text: string) => {
    setMessage(text);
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
          <Check size={14} color="#7FD3A6" />
          <Typography sx={{ fontSize: 12 }}>{message}</Typography>
        </Box>
      </Snackbar>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

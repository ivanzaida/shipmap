import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  TextField,
} from '@mui/material';
import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

/** Runs a mutation and invalidates the given query keys when it settles. */
export function useApiMutation<TInput, TResult>(
  mutationFn: (input: TInput) => Promise<TResult>,
  invalidate: QueryKey[],
  onSuccess?: (result: TResult) => void,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess,
    onSettled: () => {
      for (const key of invalidate) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });
}

/**
 * A mutation whose effect is shown at once: `apply` updates the cached query
 * data before the request, the change is rolled back if the request fails, and
 * the query is refetched afterwards. Use it for toggles, so a click flips the
 * control immediately instead of waiting for the server.
 */
export function useOptimisticMutation<TInput, TData, TResult>({
  queryKey,
  mutationFn,
  apply,
  invalidate = [],
}: {
  queryKey: QueryKey;
  mutationFn: (input: TInput) => Promise<TResult>;
  apply: (data: TData, input: TInput) => TData;
  invalidate?: QueryKey[];
}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onMutate: async (input: TInput) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<TData>(queryKey);
      if (previous !== undefined) {
        queryClient.setQueryData<TData>(queryKey, apply(previous, input));
      }
      return { previous };
    },
    onError: (_error, _input, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData<TData>(queryKey, context.previous);
      }
    },
    onSettled: () => {
      for (const key of [queryKey, ...invalidate]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });
}

export function MutationError({ error }: { error: Error | null }) {
  return error ? <Alert severity="error">{error.message}</Alert> : null;
}

/**
 * Confirmation for destructive actions. When `typeToConfirm` is set the user
 * must type that text (used for global revocation).
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  typeToConfirm,
  confirmDisabled,
  busy,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  typeToConfirm?: string;
  /** Extra readiness condition, e.g. a required reason field. */
  confirmDisabled?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  const ready = typeToConfirm === undefined || typed === typeToConfirm;
  return (
    <Dialog
      open={open}
      onClose={() => {
        setTyped('');
        onClose();
      }}
    >
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <DialogContentText component="div">{children}</DialogContentText>
        {typeToConfirm !== undefined && (
          <TextField
            sx={{ mt: 2 }}
            fullWidth
            size="small"
            label={`Type ${typeToConfirm} to confirm`}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        )}
      </DialogContent>
      <DialogActions>
        <Button
          onClick={() => {
            setTyped('');
            onClose();
          }}
        >
          Keep as is
        </Button>
        <Button
          color="error"
          variant="contained"
          disabled={!ready || confirmDisabled || busy}
          onClick={() => {
            setTyped('');
            onConfirm();
          }}
        >
          {confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** Shows a secret exactly once with a clear warning. */
export function SecretDialog({
  secret,
  title,
  description,
  onClose,
}: {
  secret: string | null;
  title: string;
  description: string;
  onClose: () => void;
}) {
  return (
    <Dialog open={secret !== null} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <Alert severity="warning" sx={{ mb: 2 }}>
          {description} It is shown only once and cannot be retrieved later.
        </Alert>
        <TextField
          fullWidth
          multiline
          value={secret ?? ''}
          slotProps={{ input: { readOnly: true, sx: { fontFamily: 'monospace' } } }}
          onFocus={(event) => event.target.select()}
        />
      </DialogContent>
      <DialogActions>
        <Button
          onClick={() => {
            if (secret) {
              void navigator.clipboard?.writeText(secret);
            }
          }}
        >
          Copy
        </Button>
        <Button variant="contained" onClick={onClose}>
          I have stored it
        </Button>
      </DialogActions>
    </Dialog>
  );
}

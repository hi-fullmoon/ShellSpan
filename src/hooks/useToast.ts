import { useCallback, useMemo } from 'react';
import { useToastStore } from '@/stores/toastStore';

export type ToastOptionsArg = number | { readonly duration?: number; readonly description?: string };

interface UseToastResult {
  toast: (message: string, options?: ToastOptionsArg) => void;
  info: (message: string, options?: ToastOptionsArg) => void;
  success: (message: string, options?: ToastOptionsArg) => void;
  error: (message: string, options?: ToastOptionsArg) => void;
}

function normalizeToastOptions(options?: ToastOptionsArg): {
  readonly duration?: number;
  readonly description?: string;
} {
  if (typeof options === 'number') return { duration: options };
  return options ?? {};
}

export function useToast(): UseToastResult {
  const addToast = useToastStore((state) => state.addToast);

  const info = useCallback(
    (message: string, options?: ToastOptionsArg): void => {
      const { duration, description } = normalizeToastOptions(options);
      addToast(message, 'info', duration, undefined, description);
    },
    [addToast],
  );

  const success = useCallback(
    (message: string, options?: ToastOptionsArg): void => {
      const { duration, description } = normalizeToastOptions(options);
      addToast(message, 'success', duration, undefined, description);
    },
    [addToast],
  );

  const error = useCallback(
    (message: string, options?: ToastOptionsArg): void => {
      const { duration, description } = normalizeToastOptions(options);
      addToast(message, 'error', duration, undefined, description);
    },
    [addToast],
  );

  return useMemo(
    () => ({ toast: info, info, success, error }),
    [error, info, success],
  );
}

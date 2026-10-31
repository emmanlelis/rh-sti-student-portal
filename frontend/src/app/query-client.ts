import { QueryClient } from '@tanstack/react-query';

/**
 * One client for the app. Status pages are polled rather than pushed, so a short
 * refetch interval is configured per query in Phase 3 when it actually matters.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: (failureCount, error) => {
        // A 4xx answer will not change on retry; only transport failures are retried.
        if (typeof error === 'object' && error !== null && 'status' in error) {
          const status = (error as { status: unknown }).status;
          if (typeof status === 'number' && status >= 400 && status < 500) return false;
        }
        return failureCount < 2;
      },
      refetchOnWindowFocus: false,
    },
  },
});

import { useQuery } from '@tanstack/react-query';

import { apiGet } from '../../lib/api';
import type { WireApplicationList } from '../applications/types';

/**
 * Every request the signed-in student has made, newest first.
 *
 * This is the same scoped read the application form uses for its single row - `GET /applications`
 * answers with the caller's own rows and nothing else, which the backend decides from the token
 * rather than from a parameter this client could set. The page asks for a full page at once because
 * a student has a handful of requests, not a thousand, and a list that needed paging to answer "did
 * the office get my form" would be the wrong kind of clever.
 */

export const myRequestKeys = { all: ['my-applications', 'all'] as const };

export function useMyRequests() {
  const query = useQuery({
    queryKey: myRequestKeys.all,
    queryFn: () => apiGet<WireApplicationList>('/api/v1/applications?perPage=100'),
    // A status the student is waiting on is written by somebody else, so the page keeps asking.
    refetchInterval: 20_000,
  });

  return {
    isLoading: query.isLoading,
    error: query.error,
    items: query.data?.items ?? [],
    total: query.data?.total ?? 0,
  };
}

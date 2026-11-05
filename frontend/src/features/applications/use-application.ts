import { useQuery } from '@tanstack/react-query';

import { apiGet } from '../../lib/api';
import type { WireApplication, WireApplicationDetail, WireApplicationList } from './types';

export const applicationKeys = {
  detail: (applicationId: string | undefined) => ['application', applicationId] as const,
};

/**
 * One application, with the timeline that produced its status.
 *
 * The same endpoint serves the student and the administrator; which row a caller may name is
 * decided by the backend's ownership check, not by this hook.
 */
export function useApplicationDetail(applicationId: string | undefined) {
  return useQuery({
    queryKey: applicationKeys.detail(applicationId),
    queryFn: () =>
      apiGet<{ application: WireApplicationDetail }>(`/api/v1/applications/${applicationId}`),
    enabled: applicationId !== undefined,
  });
}

/** The signed-in student's own newest application, read through the list they are scoped to. */
export function useMyApplication() {
  const list = useQuery({
    queryKey: ['my-applications'],
    queryFn: () => apiGet<WireApplicationList>('/api/v1/applications?perPage=1'),
  });

  const newest: WireApplication | undefined = list.data?.items[0];
  const detail = useApplicationDetail(newest?.id);

  return {
    isLoading: list.isLoading || detail.isLoading,
    error: list.error ?? detail.error,
    application: detail.data?.application,
  };
}

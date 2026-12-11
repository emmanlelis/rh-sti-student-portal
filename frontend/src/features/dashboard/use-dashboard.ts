import { useQuery } from '@tanstack/react-query';

import { apiGet } from '../../lib/api';
import type { WireBadgeCounts, WireDashboardStatistics } from './types';

export const dashboardKeys = {
  statistics: ['dashboard-statistics'] as const,
  badges: ['dashboard-badges'] as const,
};

/**
 * The office's inventory, re-read on the same cadence as the other shared worklists: a card
 * released at the desk should not stay invisible on the dashboard for minutes.
 */
export function useDashboardStatistics() {
  return useQuery({
    queryKey: dashboardKeys.statistics,
    queryFn: () => apiGet<WireDashboardStatistics>('/api/v1/dashboard/statistics'),
    refetchInterval: 20_000,
  });
}

/**
 * The five counters the administrator's menu wears.
 *
 * `enabled` is the caller's role, and it is not decoration: the read is the office's, and a student
 * who mounted it would spend every poll on a 403. The chrome hosts this rather than the dashboard
 * page because the badges sit on the menu, which is on every page of the office's work.
 */
export function useBadgeCounts(enabled: boolean) {
  return useQuery({
    queryKey: dashboardKeys.badges,
    queryFn: () => apiGet<WireBadgeCounts>('/api/v1/dashboard/badges'),
    enabled,
    refetchInterval: 20_000,
  });
}

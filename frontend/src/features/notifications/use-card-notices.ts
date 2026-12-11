import { useQuery } from '@tanstack/react-query';

import { apiGet } from '../../lib/api';
import { myCardKeys } from '../student-account/use-replacement';
import type { WireStudentMe } from '../student-account/types';
import { cardNotices, type CardNotice } from './notices';

/**
 * The student's news, from the cards they already have.
 *
 * `myCardKeys.me` is not a new key: the bell asks the same question the student's own pages ask, on
 * the same 20 s beat, so a page that is already reading `/api/v1/me` shares its answer instead of
 * opening a second poll beside it. `enabled` is the role, and it is load-bearing - the read answers
 * 403 for an administrator, who has no card to be told about.
 */
export function useCardNotices(enabled: boolean): {
  readonly notices: readonly CardNotice[];
  readonly isLoading: boolean;
} {
  const query = useQuery({
    queryKey: myCardKeys.me,
    queryFn: () => apiGet<WireStudentMe>('/api/v1/me'),
    enabled,
    refetchInterval: 20_000,
  });

  return {
    notices: cardNotices(query.data?.idRecords ?? []),
    isLoading: query.isLoading,
  };
}

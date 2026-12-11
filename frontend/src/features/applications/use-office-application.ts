import { useMutation, useQueryClient } from '@tanstack/react-query';

import { apiPost } from '../../lib/api';
import type { OfficeIdentityBody } from './office-application-form';
import { applicationKeys } from './use-application';
import type { WireApplication } from './types';

/**
 * File an application for the student standing at the desk.
 *
 * `POST /applications/office` is the counter's door: it claims the roster row behind the number typed
 * on this screen - reusing it when the school already holds one, creating it when nobody has registered
 * yet - and opens the draft that row's request will be written on, stamped `source = 'office'`. It is
 * the only way a request enters this system without anybody signing in, and the stamp is what later
 * lets it leave draft without a verified account.
 *
 * The request is idempotent the student route's way: pressing the button again on the same number
 * continues the draft that exists rather than filing a second one. That is why the application id in
 * the answer is worth holding in a cache key - the same key the rest of this form reads through - and
 * why a double click costs nothing but a second read.
 *
 * Nothing here is written about the student beyond that row and the draft: no login, no account, no
 * password to hand out. A walk-in who signs up online later finds the request the office filed for them
 * already sitting in their own list.
 */

type ApplicationResponse = { readonly application: WireApplication };

export function useFileAtCounter() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (body: OfficeIdentityBody) => {
      const result = await apiPost<ApplicationResponse>('/api/v1/applications/office', body);
      return result.application;
    },
    onSuccess: (application) => {
      // The draft was written a moment ago and this screen is about to read it back, so the detail key
      // is seeded with the answer rather than showing a spinner for a row already in hand. Seeded data
      // is stale on arrival, so the mount still asks the detail endpoint for the timeline and the
      // account column this response does not carry.
      queryClient.setQueryData(applicationKeys.detail(application.id), { application });
      void queryClient.invalidateQueries({
        queryKey: ['applications-of-student', application.studentId],
      });
    },
  });
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiGet, apiPatch, apiPost } from '../../lib/api';
import { dashboardKeys } from '../dashboard/use-dashboard';
import type {
  PrintRequest,
  WireCardBack,
  WireCardBackDefaults,
  WireCardFraming,
  WireDeactivateResult,
  WireIdRecord,
  WireIdRecordList,
  WirePairResult,
  WirePrintResult,
} from './types';

/**
 * The office's read of the card queue, and the writes the lifecycle allows.
 *
 * All of them are thin on purpose: which card may be printed, marked ready, released or
 * deactivated is decided by the service against locked rows, so a refusal arrives as an ordinary
 * `ApiRequestError` and the screen shows the server's sentence rather than predicting it. Every
 * write re-reads the queue and the dashboard, because a card that moved changes both the worklist
 * and the counts the office triages from.
 */

export const idRecordKeys = {
  list: ['id-records'] as const,
};

/**
 * The school's standing back, kept out of the `id-records` prefix on purpose.
 *
 * It is not a card and no card write moves it, so the invalidation graph says so: saving a card's back
 * re-reads the cards, saving the school's back re-reads the school's back. The desk that prints then
 * re-derives every preview from the fresh ink, because the ink was never in the card row to begin with.
 */
export const cardBackDefaultsKeys = {
  standing: ['card-back-defaults'] as const,
};

export type IdRecordFilter = {
  readonly page: number;
  readonly status?: string;
  /**
   * Narrow to cards whose holder does (`tagged`) or does not (`untagged`) wear a live RFID credential.
   *
   * Server-side, because it is a page of work: a list that filtered after fetching would show twenty
   * rows of which eleven had already been tagged, and hide the nine that had not onto page two.
   */
  readonly rfid?: 'tagged' | 'untagged';
  /**
   * Part of a student number, a name, a card number or a request number.
   *
   * Server-side for the same reason `rfid` is: the register is a page of work, and a box that
   * filtered the twenty rows it had already fetched would hide the match on page two.
   */
  readonly search?: string;
};

export function useIdRecordQueue(filter: IdRecordFilter) {
  const params = new URLSearchParams({ page: String(filter.page), perPage: '20' });
  if (filter.status) params.set('status', filter.status);
  if (filter.rfid) params.set('rfid', filter.rfid);
  if (filter.search) params.set('search', filter.search);

  return useQuery({
    queryKey: [
      ...idRecordKeys.list,
      filter.page,
      filter.status ?? 'any',
      filter.rfid ?? 'either',
      filter.search ?? 'all text',
    ],
    queryFn: () => apiGet<WireIdRecordList>(`/api/v1/id-records?${params.toString()}`),
    // Two administrators at one desk should not each stare at their own stale copy of a card.
    refetchInterval: 20_000,
  });
}

function useCardInvalidation() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: idRecordKeys.list });
    void queryClient.invalidateQueries({ queryKey: dashboardKeys.statistics });
  };
}

/**
 * One pass at the printer. A second call is a second attempt, not a replay - the response carries
 * the server's attempt number, which is what the notice reports.
 */
export function usePrintRecord() {
  const invalidate = useCardInvalidation();

  return useMutation({
    mutationFn: ({ recordId, body }: { readonly recordId: string; readonly body: PrintRequest }) =>
      apiPost<WirePrintResult>(`/api/v1/id-records/${recordId}/print`, body),
    onSuccess: invalidate,
  });
}

/** The office's word that a printed card may be handed over. Restating it is the same answer. */
export function useMarkReady() {
  const invalidate = useCardInvalidation();

  return useMutation({
    mutationFn: ({ recordId }: { readonly recordId: string }) =>
      apiPost<WirePairResult>(`/api/v1/id-records/${recordId}/ready-for-release`),
    onSuccess: invalidate,
  });
}

/** The hand-over itself: the card is the student's, and both halves say so. */
export function useReleaseCard() {
  const invalidate = useCardInvalidation();

  return useMutation({
    mutationFn: ({ recordId }: { readonly recordId: string }) =>
      apiPost<WirePairResult>(`/api/v1/id-records/${recordId}/release`),
    onSuccess: invalidate,
  });
}

/** Withdrawal of a card the student is holding. One row moves; the hand-over stays. */
export function useDeactivateCard() {
  const invalidate = useCardInvalidation();

  return useMutation({
    mutationFn: ({ recordId }: { readonly recordId: string }) =>
      apiPost<WireDeactivateResult>(`/api/v1/id-records/${recordId}/deactivate`),
    onSuccess: invalidate,
  });
}

/**
 * Where the desk put the two pictures, saved onto the card itself.
 *
 * Both halves travel in every body, because a key left out and a key set to `null` are different
 * answers and the route refuses to guess between them: `null` means put that picture back the way the
 * student left it. Which cards may be framed is the service's decision against a locked row, so a
 * released or superseded card arrives here as a refusal to show, not a retry.
 *
 * The re-read is what makes a save stick: the queue row the preview is drawn from carries the framing,
 * so invalidating it lands the desk on the numbers the database holds rather than the ones it dragged.
 */
export function useSaveFraming() {
  const invalidate = useCardInvalidation();

  return useMutation({
    mutationFn: ({
      recordId,
      framing,
    }: {
      readonly recordId: string;
      readonly framing: WireCardFraming;
    }) => apiPatch<{ record: WireIdRecord }>(`/api/v1/id-records/${recordId}/framing`, framing),
    onSuccess: invalidate,
  });
}

/**
 * What the office wrote on the back of this card, saved onto the card itself.
 *
 * The same three-way body as the framing, and the same reason: a key left out is not a key set to
 * `null`, and the desk means something by each of them. All three always travel together, so a card
 * cannot hold the Principal's name from one save and another Principal's ink from an earlier one.
 *
 * Which cards may be written on is again the service's decision against a locked row, and it is the
 * same answer framing gives - a released, replaced or deactivated card is closed - so it arrives as a
 * refusal to show rather than a retry. The re-read is what makes the ink stick: the queue row the
 * preview is drawn from carries the back, so invalidating lands the desk on the strokes the database
 * holds rather than the ones the pointer left behind.
 */
export function useSaveCardBack() {
  const invalidate = useCardInvalidation();

  return useMutation({
    mutationFn: ({ recordId, back }: { readonly recordId: string; readonly back: WireCardBack }) =>
      apiPatch<{ record: WireIdRecord }>(`/api/v1/id-records/${recordId}/back`, back),
    onSuccess: invalidate,
  });
}

/**
 * The Learner Reference Number this card was printed with, keyed onto the card.
 *
 * One value, and unlike the two writes above it, it is accepted at every status: the number the office
 * learns the day a student comes back for their plastic is the same number it would have learned at the
 * printer, and a released card is the one whose number is missing. `null` clears it, which is the answer
 * when the office finds it keyed the wrong learner's. The re-read lands the desk - and the student's own
 * virtual ID, which reads the same column - on what the database holds.
 */
export function useSaveCardLrn() {
  const invalidate = useCardInvalidation();

  return useMutation({
    mutationFn: ({ recordId, lrn }: { readonly recordId: string; readonly lrn: string | null }) =>
      apiPatch<{ record: WireIdRecord }>(`/api/v1/id-records/${recordId}/lrn`, { lrn }),
    onSuccess: invalidate,
  });
}

/**
 * What the school signs once, so that no card has to be signed at the desk.
 *
 * The read is what every card preview falls back to, which is why it is polled like the queue is: an
 * office that prints from a stale copy of the standing ink prints last term's Principal's signature on
 * this term's cards, and does it a hundred times before anyone notices.
 */
export function useCardBackDefaults() {
  return useQuery({
    queryKey: cardBackDefaultsKeys.standing,
    queryFn: () => apiGet<{ defaults: WireCardBackDefaults }>('/api/v1/id-records/back-defaults'),
    refetchInterval: 20_000,
  });
}

/**
 * The school's back, replaced whole.
 *
 * Three values and one write, because a card prints all three of them together: a partial save would
 * let a new Principal's signature sit above last year's school years, which is the one combination no
 * office ever chose. No cards are re-read on success - the cards that inherit this ink store nothing,
 * and their rows are unchanged - but the desk's own copy of the standing record has to be the version
 * the database serialized, since that is the one whose coordinates were rounded.
 */
export function useSaveCardBackDefaults() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (back: WireCardBackDefaults) =>
      apiPatch<{ defaults: WireCardBackDefaults }>('/api/v1/id-records/back-defaults', back),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: cardBackDefaultsKeys.standing });
    },
  });
}

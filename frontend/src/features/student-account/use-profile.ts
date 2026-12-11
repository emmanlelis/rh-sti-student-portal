import { useMutation, useQueryClient } from '@tanstack/react-query';

import { DOCUMENT_UPLOAD_FIELD } from '@rh-sti/shared';

import { apiDelete, apiPatch, apiPostForm } from '../../lib/api';
import { useSession } from '../auth/session';
import type { WireStudentRecord } from '../accounts/types';
import type { ProfilePayload } from './profile-edit';

/**
 * The three writes the profile page makes, and what each one does to the caches.
 *
 * All three answer with the student record as the database now holds it, so the page never has to
 * guess what a save or an upload produced - it re-reads the same shape it displayed. What the response
 * cannot do is reach the other copies of those facts: the roster row is cached under its own key, the
 * avatar's bytes under the path they were fetched from, and the name in the header inside the session.
 * Each of the three is named below, because a page that quietly kept showing the old answer to a
 * question the student has just re-asked is the bug this file exists to prevent.
 */

/** Where one student's roster row is cached - the key `useStudentRecord` reads under. */
export function studentRecordKey(studentId: string): readonly ['student-record', string] {
  return ['student-record', studentId] as const;
}

/**
 * The address the avatar's bytes are read from, for the student whose record is on screen.
 *
 * The backend hands this very string to the page as `record.profilePhoto.contentPath`; it is rebuilt
 * here because a write that *removes* the picture has no path left in its answer to evict the cached
 * bytes with, and the student id is the only thing that goes into it. `backend/test/profile-photo.test.ts`
 * pins the two copies against each other, so a route that moves leaves a failing test rather than a
 * profile that shows yesterday's photograph for the rest of the session.
 */
export function profilePhotoContentPath(studentId: string): string {
  return `/api/v1/students/${studentId}/profile-photo/content`;
}

/**
 * The bytes of the avatar, cached by `useDocumentObjectUrl` under the path they came from.
 *
 * One hour of staleness is right for a photograph that only changes when its owner says so, and wrong
 * for the moment after that owner says so - which is why both photo writes name this key.
 */
function profilePhotoBytesKey(studentId: string): readonly ['document-bytes', string] {
  return ['document-bytes', profilePhotoContentPath(studentId)] as const;
}

/**
 * Put the answer in the cache, and evict the bytes it replaced.
 *
 * All three writes answer with the record as the database now holds it, so it is worth showing
 * immediately rather than after a round trip that reads the same row back. The bytes are the opposite
 * case: they live under a path that does not change when the picture behind it does, which is exactly
 * why the cached copy cannot be trusted to still be the student's face.
 */
function showRecord(
  queryClient: ReturnType<typeof useQueryClient>,
  studentId: string,
  record: WireStudentRecord,
): void {
  queryClient.setQueryData(studentRecordKey(studentId), record);
  void queryClient.invalidateQueries({ queryKey: profilePhotoBytesKey(studentId) });
}

/**
 * Save the whole profile in one request.
 *
 * Not a diff, and not one request per box: the name, the login and the details are one statement about
 * who the student is, and two writes would be two chances for it to half-happen. The session is
 * refreshed after the cache because the header reads `user.fullName` and the form seeds its baseline
 * from `user.email` - both of which this request may have just moved.
 *
 * A refusal is the server's to explain. `EMAIL_IN_USE` arrives as a 409 whose sentence names the
 * address, `ApiRequestError` carries it, and the page puts it in the panel beside the button.
 */
export function useSaveProfile(studentId: string | undefined) {
  const queryClient = useQueryClient();
  const { refresh } = useSession();

  return useMutation({
    mutationFn: async (payload: ProfilePayload) => {
      if (!studentId) throw new Error('There is no student record to save.');
      return apiPatch<WireStudentRecord>(`/api/v1/students/${studentId}/profile`, payload);
    },
    onSuccess: async (record) => {
      if (studentId) showRecord(queryClient, studentId, record);
      await refresh();
    },
  });
}

export type ProfilePhotoVariables = {
  readonly file: File;
  /** Fractions from 0 to 1, as the bytes leave the browser. */
  readonly onProgress?: (fraction: number) => void;
};

/**
 * Replace the avatar.
 *
 * The multipart field name is the contract - `DOCUMENT_UPLOAD_FIELD`, the same one the card photograph
 * uses - and nothing else travels with the file: the account holds one picture at a time, so the
 * student is not naming a location, they are handing the school a picture to keep until the next one.
 * The bytes go through `XMLHttpRequest` for the same reason the application's do, which is that a
 * 5 MB photo on a phone connection deserves a bar rather than a spinner.
 *
 * Only the bytes cache is evicted. The record query is too, by the same call, because the row now
 * carries a new `updatedAt` and a new MIME type.
 */
export function useUploadProfilePhoto(studentId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ file, onProgress }: ProfilePhotoVariables) => {
      if (!studentId) throw new Error('There is no student account to hold a picture.');

      const form = new FormData();
      // The third argument is the name the browser reports; it is never stored, and the server decides
      // what the file is from its bytes rather than from it.
      form.set(DOCUMENT_UPLOAD_FIELD, file, file.name);

      return apiPostForm<WireStudentRecord>(
        `/api/v1/students/${studentId}/profile-photo`,
        form,
        onProgress,
      );
    },
    onSuccess: (record) => {
      if (studentId) showRecord(queryClient, studentId, record);
    },
  });
}

/**
 * Take the avatar away.
 *
 * `DELETE` because the route means the word, and because "no picture" is an answer the student is
 * allowed to give: the record comes back with `profilePhoto: null`, and the bytes the row pointed at
 * are gone from the volume behind it.
 */
export function useRemoveProfilePhoto(studentId: string | undefined) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async () => {
      if (!studentId) throw new Error('There is no student account to remove a picture from.');
      return apiDelete<WireStudentRecord>(`/api/v1/students/${studentId}/profile-photo`);
    },
    onSuccess: (record) => {
      if (studentId) showRecord(queryClient, studentId, record);
    },
  });
}

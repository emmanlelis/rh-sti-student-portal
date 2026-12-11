import { Router } from 'express';

import { DOCUMENT_UPLOAD_FIELD } from '@rh-sti/shared';

import { requirePrincipal } from '../../http/request-context.js';
import { parseBody, parseParams, parseQuery } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import { requireStudentRecordAccess } from '../../middleware/require-student-record-access.js';
import { uploadSingleField } from '../documents/routes.js';
import { noFileSuppliedError } from '../documents/service.js';
import {
  accountStatusUpdateSchema,
  deletedAccountListQuerySchema,
  passwordResetSchema,
  studentIdParamSchema,
  studentListQuerySchema,
  updateEmergencyContactSchema,
  updateProfileSchema,
} from './schemas.js';
import type { StudentsService } from './service.js';

/**
 * The student record surface.
 *
 * `authenticate` is applied by the API router for the whole `/api/v1` subtree in later
 * phases, so each route states its authorisation here explicitly rather than assuming
 * an outer guard exists - a missing `authenticate` on a new route must fail closed.
 */
export function createStudentsRouter(service: StudentsService): Router {
  const router = Router();

  router.get('/students', authenticate, requireRole('admin'), async (request, response) => {
    response.json(await service.list(parseQuery(request, studentListQuerySchema)));
  });

  router.get(
    '/students/:studentId',
    authenticate,
    requireStudentRecordAccess(service.studentIdOfUser),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);
      response.json(await service.record(studentId));
    },
  );

  /**
   * The emergency contact, corrected after sign-up.
   *
   * `requireStudentRecordAccess` and not `requireRole('admin')`, because this is the student's own
   * detail and the whole point of asking for it at registration was that it can be corrected when it
   * stops being true. The same middleware the read above uses is what keeps one student from writing
   * another's: it passes an administrator and refuses anybody who is not the row they named.
   *
   * PATCH with all three parts, and no request that removes the contact - see
   * `updateEmergencyContactSchema`. The answer is the record, so the form that asked can show the
   * value the database now holds rather than the one it typed.
   */
  router.patch(
    '/students/:studentId/emergency-contact',
    authenticate,
    requireStudentRecordAccess(service.studentIdOfUser),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);
      const body = parseBody(request, updateEmergencyContactSchema);

      response.json(
        await service.updateEmergencyContact(
          studentId,
          {
            name: body.emergencyContactName,
            relation: body.emergencyContactRelation,
            number: body.emergencyContactNumber,
          },
          requirePrincipal(request).subject,
        ),
      );
    },
  );

  /**
   * The profile, corrected after sign-up.
   *
   * One route for the whole form, and one write behind it, because the name, the login and the
   * details are one statement about who the student is: two requests would be two chances for the
   * save to half-happen, and a student who renamed themselves but whose email refusal scrolled past
   * them has an account that describes two different people.
   *
   * The student number is not a field here and no body can make it one - see `updateProfileSchema`.
   */
  router.patch(
    '/students/:studentId/profile',
    authenticate,
    requireStudentRecordAccess(service.studentIdOfUser),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);
      const body = parseBody(request, updateProfileSchema);

      response.json(
        await service.updateProfile(studentId, body, requirePrincipal(request).subject),
      );
    },
  );

  /**
   * The avatar, replaced.
   *
   * `POST` on a path that names the picture rather than a `PUT` of it, because the account holds one
   * at a time and every accepted request makes a new object: the student is not writing to a known
   * location, they are handing the school a picture to keep until the next one.
   *
   * The file is parsed before the row is looked at, which is the only order a multipart route can
   * have - and the size ceiling that comes with it is the same 5 MiB the card photograph is held to,
   * because a picture that would break the printer breaks nothing here, but a picture that big is
   * not an avatar either.
   *
   * `requireStudentRecordAccess`, so an administrator at the counter can put a proper photo on a
   * student's account. What it does *not* buy is a second door to the card: this writes the account's
   * avatar and nothing else, while the photograph a card is printed from stays an application
   * document a reviewer judges.
   */
  router.post(
    '/students/:studentId/profile-photo',
    authenticate,
    requireStudentRecordAccess(service.studentIdOfUser),
    uploadSingleField(DOCUMENT_UPLOAD_FIELD),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);

      const file = request.file;
      if (!file) throw noFileSuppliedError();

      response.json(
        await service.uploadProfilePhoto(studentId, file.buffer, requirePrincipal(request).subject),
      );
    },
  );

  /** Take the avatar away. The record comes back, with `profilePhoto: null` in it. */
  router.delete(
    '/students/:studentId/profile-photo',
    authenticate,
    requireStudentRecordAccess(service.studentIdOfUser),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);

      response.json(await service.removeProfilePhoto(studentId, requirePrincipal(request).subject));
    },
  );

  /**
   * The bytes of the avatar, and the only way they are served.
   *
   * Same story as a document's content: the path in `profilePhoto.contentPath` is an API path that
   * re-runs the ownership check, never a URL into the volume, so a link shared from a browser tab
   * gets a 401 rather than somebody's photograph.
   *
   * `no-store` because one student's picture has no business being held in a shared cache, and
   * `nosniff` with the type the bytes were sniffed as, because a browser that guesses will render an
   * uploaded file as whatever it likes.
   */
  router.get(
    '/students/:studentId/profile-photo/content',
    authenticate,
    requireStudentRecordAccess(service.studentIdOfUser),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);
      const content = await service.profilePhotoContent(studentId);

      response.set('Content-Type', content.mimeType);
      response.set('Content-Disposition', `inline; filename="${content.fileName}"`);
      response.set('X-Content-Type-Options', 'nosniff');
      response.set('Cache-Control', 'private, no-store');
      response.send(content.body);
    },
  );

  router.patch(
    '/students/:studentId/account',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);
      const body = parseBody(request, accountStatusUpdateSchema);

      response.json(
        await service.recordAccountDecision(
          studentId,
          body.status,
          requirePrincipal(request).subject,
        ),
      );
    },
  );

  router.post(
    '/students/:studentId/reset-password',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);
      const body = parseBody(request, passwordResetSchema);

      // 200 with a count, not a session: the administrator who typed the new secret is not the
      // person who will sign in with it, and nothing here should look like a login to the client.
      response.json(
        await service.resetStudentPassword(
          studentId,
          body.password,
          requirePrincipal(request).subject,
        ),
      );
    },
  );

  /**
   * Withdraw an account: off the roster, out of the sign-in, onto the Recently Deleted shelf.
   *
   * `DELETE` rather than a `PATCH` of some new status, because this is the one action on this screen
   * that takes a student away, and a verb that says so is the difference between an administrator
   * reading the audit log and guessing from a status field. Since 2026-11-30 it hides two rows rather
   * than destroying them, which is what makes the shelf below able to offer Restore - and the response
   * is still empty for the reason it always was: the record this click produces is the ledger entry
   * the shelf reads, not a student payload, and returning the fields of a person the office just
   * removed would be a copy of data they asked to stop seeing.
   *
   * The caller is always an administrator, so no ownership check runs here - and no student can reach
   * their own row through it either, because the path names a `students` id and an administrator has
   * none. That is what keeps the route from being a way for a signed-in student to erase themselves
   * out of the roster.
   */
  router.delete(
    '/students/:studentId',
    authenticate,
    requireRole('admin'),
    async (request, _response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);

      await service.deleteAccount(studentId, requirePrincipal(request).subject);

      _response.status(204).end();
    },
  );

  /**
   * Put a withdrawn account back on the roster.
   *
   * `POST` with an action segment, in the shape the restore of a deleted request takes: the resource
   * is not being created, replaced or removed, and a verb that lies about which of those is happening
   * is worse on a reversible action than on an irreversible one.
   *
   * It answers with the state rather than the record, because the client's next act is a refresh of
   * two lists - the roster it hid from and the shelf it appeared on - and one field saying the call
   * worked is all either of them needs. 200 and not 204 because a restore is a success the operator
   * should see in the response body the same way the request shelf's restore says so.
   */
  router.post(
    '/students/:studentId/restore',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);

      response.json(await service.restoreAccount(studentId, requirePrincipal(request).subject));
    },
  );

  /**
   * Erase an account and every record the student owns.
   *
   * `DELETE` with an action segment rather than a bare `DELETE /students/:studentId`, for the reason
   * the request and card purges are shaped the same way: the verbless route above hides a student and
   * keeps their file, and this destroys both. Two doors with two rules would otherwise read as one
   * door with a mood - and only one of them can be undone from the shelf.
   *
   * It answers with counts and not 204 because there is nothing left to look up. The office cannot
   * verify an erasure by refreshing a list that no longer contains the row, so the response is the
   * receipt: how many requests, cards, credentials and passages went with the account.
   */
  router.delete(
    '/students/:studentId/purge',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);

      response.json(await service.purgeAccount(studentId, requirePrincipal(request).subject));
    },
  );

  /**
   * Read the deletion ledger: the accounts that were withdrawn, newest first.
   *
   * The other half of the routes above. A withdrawal takes the student off the roster, so without
   * this read the office's only knowledge of a removal is the screen it was watching at the time -
   * and an account that vanished from a list is indistinguishable from a client that failed to
   * refresh. It is also the only door to the two acts that follow: the row names the student both
   * Restore and Delete forever are addressed to.
   *
   * Admin-only, for the reason the write is: the rows name a student, their email and the
   * administrator who removed them. A student has no standing to see who deleted whom, and the
   * ledger's own promise is to the institution rather than to the person whose row is hidden.
   *
   * The path sits outside `/students` because the answer is not about a student the roster holds -
   * most of what it lists is exactly what a `/students/:id` read no longer returns.
   */
  router.get(
    '/account-deletions',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      response.json(
        await service.deletedAccounts(parseQuery(request, deletedAccountListQuerySchema)),
      );
    },
  );

  return router;
}

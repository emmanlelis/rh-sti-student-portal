import { Router } from 'express';

import { requirePrincipal } from '../../http/request-context.js';
import { parseBody, parseParams, parseQuery } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/require-role.js';
import { requireStudentRecordAccess } from '../../middleware/require-student-record-access.js';
import {
  accountStatusUpdateSchema,
  studentIdParamSchema,
  studentListQuerySchema,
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

  router.patch(
    '/students/:studentId/account',
    authenticate,
    requireRole('admin'),
    async (request, response) => {
      const { studentId } = parseParams(request, studentIdParamSchema);
      const body = parseBody(request, accountStatusUpdateSchema);

      response.json(
        await service.setAccountStatus(studentId, body.status, requirePrincipal(request).subject),
      );
    },
  );

  return router;
}

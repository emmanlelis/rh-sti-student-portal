import { Router, type RequestHandler } from 'express';
import multer from 'multer';

import { DOCUMENT_UPLOAD_FIELD, MAX_DOCUMENT_BYTES } from '@rh-sti/shared';

import { badRequest, payloadTooLarge, unprocessable } from '../../http/errors.js';
import { requireActor } from '../../http/request-context.js';
import { parseBody, parseParams } from '../../http/validate.js';
import { authenticate } from '../../middleware/authenticate.js';
import { resolveStudentScope } from '../../middleware/resolve-student-scope.js';
import { applicationIdParamSchema } from '../applications/schemas.js';
import { noFileSuppliedError, type DocumentsService } from './service.js';
import { documentIdParamSchema, uploadDocumentBodySchema } from './schemas.js';

/**
 * Photo and signature upload, plus the only two ways their bytes are ever served.
 *
 * The upload is multipart, so it is parsed here and nowhere else: `express.json` in
 * `app.ts` ignores this content type and the size ceiling for these routes is the one
 * below, which is the same number the validator and the database CHECK use.
 *
 * Bytes go to memory, never to disk. Multer's temp-file mode would put an unvalidated
 * upload on the filesystem before the image inspection has run, and the whole point of the
 * inspection is that nothing unvalidated reaches storage.
 */

const upload = multer({
  // `files: 1` and `fields` are part of the limit story: a request cannot smuggle extra
  // parts past a handler that only reads one.
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 4, fieldNameSize: 64 },
});

function uploadSingleField(field: string): RequestHandler {
  const handler = upload.single(field);

  return (request, response, next) => {
    handler(request, response, (error?: unknown) => {
      if (!error) {
        next();
        return;
      }

      if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          next(
            payloadTooLarge(
              `The image is larger than the ${Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024))} MB limit.`,
            ),
          );
          return;
        }
        if (error.code === 'LIMIT_UNEXPECTED_FILE' || error.code === 'LIMIT_FILE_COUNT') {
          next(
            unprocessable('Only one image may be uploaded per request.', [
              { path: field, message: 'Upload exactly one file.' },
            ]),
          );
          return;
        }
        next(badRequest('The upload could not be read.'));
        return;
      }

      // A malformed multipart body is a client error, and the message from busboy can
      // contain fragments of the request - so it is logged, not echoed.
      next(badRequest('The upload could not be read.'));
    });
  };
}

export type DocumentsRouterDependencies = {
  readonly service: DocumentsService;
  readonly resolveStudentIdOfUser: (userId: string) => Promise<string | null>;
};

export function createDocumentsRouter(deps: DocumentsRouterDependencies): Router {
  const { service, resolveStudentIdOfUser } = deps;
  const router = Router();

  router.post(
    '/applications/:applicationId/documents',
    authenticate,
    resolveStudentScope(resolveStudentIdOfUser),
    uploadSingleField(DOCUMENT_UPLOAD_FIELD),
    async (request, response) => {
      const { applicationId } = parseParams(request, applicationIdParamSchema);

      // `type` arrives as a multipart text field, so it is parsed only after multer has
      // populated `req.body`. A request with no file part is a 422, not a 500.
      const file = request.file;
      if (!file) throw noFileSuppliedError();

      const { type } = parseBody(request, uploadDocumentBodySchema);

      const metadata = await service.upload({
        actor: requireActor(request),
        applicationId,
        documentType: type,
        bytes: file.buffer,
      });

      response.status(201).json({ document: metadata });
    },
  );

  router.get(
    '/documents/:documentId',
    authenticate,
    resolveStudentScope(resolveStudentIdOfUser),
    async (request, response) => {
      const { documentId } = parseParams(request, documentIdParamSchema);
      response.json({ document: await service.metadata(requireActor(request), documentId) });
    },
  );

  /**
   * The bytes. There is no public path to a stored file: this handler resolves the row,
   * checks ownership, then reads through the provider.
   *
   * `no-store` because a shared cache in front of a school's proxy would otherwise hold
   * one student's photograph; `nosniff` plus the sniffed MIME type because a browser that
   * guesses content types from bytes will render an uploaded file as whatever it likes.
   */
  router.get(
    '/documents/:documentId/content',
    authenticate,
    resolveStudentScope(resolveStudentIdOfUser),
    async (request, response) => {
      const { documentId } = parseParams(request, documentIdParamSchema);
      const content = await service.content(requireActor(request), documentId);

      response.set('Content-Type', content.mimeType);
      response.set('Content-Disposition', `inline; filename="${content.fileName}"`);
      response.set('X-Content-Type-Options', 'nosniff');
      response.set('Cache-Control', 'private, no-store');
      response.send(content.body);
    },
  );

  return router;
}

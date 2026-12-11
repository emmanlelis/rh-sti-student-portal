import { storageRoot } from '../../config/env.js';
import { createLocalDiskStorage } from './local-disk.js';
import type { StorageKey, StorageProvider } from './provider.js';

/**
 * The one place that knows both which provider is in use and how keys are laid out.
 *
 * Switching to S3-compatible storage means writing another module that satisfies
 * {@link StorageProvider} and returning it from this factory - plus setting the bucket
 * name in the environment. Nothing else in the codebase changes, because nothing else is
 * allowed to build a path, a URL, or a bucket name.
 */

export const DOCUMENTS_STORAGE_PREFIX = 'documents';

/**
 * Keys are derived from the document row's uuid, never from the uploaded filename: a
 * client-supplied name is an XSS, path-traversal and collision vector all at once, and it
 * carries no information this system needs. The two-character shard exists so one
 * directory does not end up holding every photograph the school has ever taken.
 */
export function documentStorageKey(documentId: string, extension: string): StorageKey {
  return `${DOCUMENTS_STORAGE_PREFIX}/${documentId.slice(0, 2)}/${documentId}.${extension}`;
}

/**
 * The prefix the orphan sweep and the health probe look under, kept separate from `documents`
 * because the two kinds of object have different owners: one is swept by reference to
 * `student_documents`, the other to a column on `students`.
 */
export const PROFILE_PHOTOS_STORAGE_PREFIX = 'profile-photos';

/**
 * The account's avatar, named the same way - from a fresh uuid, never from the student's id.
 *
 * A key per *upload* rather than one key per student is what makes a replacement safe to write: the
 * new bytes land beside the old ones, the row is moved over in one statement, and only then does the
 * old object go. Two students overwriting one `students/<id>.jpg` would need the file write inside
 * the transaction, and a file write cannot roll back.
 */
export function profilePhotoStorageKey(photoId: string, extension: string): StorageKey {
  return `${PROFILE_PHOTOS_STORAGE_PREFIX}/${photoId.slice(0, 2)}/${photoId}.${extension}`;
}

export function createStorageProvider(): StorageProvider {
  return createLocalDiskStorage({ root: storageRoot });
}

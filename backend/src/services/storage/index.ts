import { storageRoot, storageSettings } from '../../config/env.js';
import { createLocalDiskStorage, probeStorageRoot } from './local-disk.js';
import { createS3Storage, type S3StorageProvider } from './s3.js';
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
  if (storageSettings.kind === 's3') return createS3Storage(storageSettings.s3);
  return createLocalDiskStorage({ root: storageRoot });
}

/** What `/health/ready` reports about stored bytes: one of three states and one hint. */
export type StorageProbe = {
  readonly status: 'ok' | 'missing' | 'not_writable';
  readonly hint: string | null;
};

/**
 * Readiness of whichever provider this process was configured with.
 *
 * The disk branch asks whether a directory is writable; the bucket branch asks whether the
 * credentials reach it. Both answers mean the same thing to the caller - an upload would fail
 * right now - but the hint has to name the thing the operator can actually change. Setting
 * `STORAGE_PROVIDER=s3` and still probing `STORAGE_DIR` would report a directory nobody uses
 * and stay silent about a bucket that does not exist.
 *
 * Built once and kept: an `S3Client` owns a connection pool, and this runs on every readiness
 * poll an orchestrator makes.
 */
let probeProvider: S3StorageProvider | null = null;

export async function probeStorage(): Promise<StorageProbe> {
  if (storageSettings.kind !== 's3') {
    const state = await probeStorageRoot(storageRoot);
    return {
      status: state,
      hint:
        state === 'ok'
          ? null
          : `STORAGE_DIR ${state === 'missing' ? 'does not exist' : 'is not writable'}: ${storageRoot}`,
    };
  }

  probeProvider ??= createS3Storage(storageSettings.s3);
  const bucket = storageSettings.s3.bucket;
  const state = await probeProvider.probe();

  return {
    status: state,
    hint:
      state === 'ok'
        ? null
        : state === 'missing'
          ? `S3_BUCKET "${bucket}" was not found. Check the bucket name against the project it lives in.`
          : `S3 bucket "${bucket}" is not usable with this configuration. Check S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and S3_ENDPOINT_URL.`,
  };
}

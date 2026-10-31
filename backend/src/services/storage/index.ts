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

export function createStorageProvider(): StorageProvider {
  return createLocalDiskStorage({ root: storageRoot });
}

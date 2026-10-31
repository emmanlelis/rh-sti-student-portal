/**
 * StorageProvider - the only way application code touches stored files.
 *
 * Student photographs and signatures are personal data (requirement 17), so the
 * contract is written so that a future move to S3-compatible object storage is one new
 * provider file plus one line in the factory: no route, service or table changes, and no
 * URL stored anywhere in the database that would have to be rewritten afterwards. The
 * database column is `storage_key` - an opaque key inside the provider's namespace, not
 * a path and not a URL.
 *
 * Values are buffers, not streams. Uploads are capped by MAX_DOCUMENT_BYTES (5 MiB)
 * before anything is written, so the working set is bounded and a partial-stream bug
 * cannot leave a half-file behind. If that ceiling ever rises, add a stream method here
 * rather than switching callers to a different shape.
 */

/** Forward-slash separated, provider-relative, e.g. `documents/1b/1b9f...c3.jpg`. */
export type StorageKey = string;

/**
 * One entry of a listing. `lastModifiedMs` is null when the backend cannot say - and a
 * caller that needs an age (the orphan sweep) must then decline to act rather than guess.
 */
export type StorageEntry = {
  readonly key: StorageKey;
  readonly sizeBytes: number;
  readonly lastModifiedMs: number | null;
};

export interface StorageProvider {
  readonly kind: 'local-disk' | 's3';

  /**
   * Write a new object. Keys are never reused by design (each carries the document's
   * uuid), so an existing key means a bug or a collision and must fail rather than
   * silently replace bytes that a database row already describes.
   */
  put(key: StorageKey, body: Uint8Array): Promise<void>;

  get(key: StorageKey): Promise<Buffer>;

  exists(key: StorageKey): Promise<boolean>;

  /** Idempotent: deleting a key that is already gone is success, not an error. */
  delete(key: StorageKey): Promise<void>;

  /** Entries under `prefix`, used by the orphan sweep. Not called on a request path. */
  list(prefix: StorageKey): Promise<readonly StorageEntry[]>;
}

export class InvalidStorageKeyError extends Error {
  constructor(key: string) {
    super(`Storage key is not in an accepted form: ${key.slice(0, 80)}`);
    this.name = 'InvalidStorageKeyError';
  }
}

export class StorageObjectMissingError extends Error {
  constructor(key: string) {
    super(`Stored object is missing for key ${key}`);
    this.name = 'StorageObjectMissingError';
  }
}

export class StorageObjectConflictError extends Error {
  constructor(key: string) {
    super(`Stored object already exists for key ${key}`);
    this.name = 'StorageObjectConflictError';
  }
}

/**
 * Keys reach the filesystem, so this is a trust boundary. An allowlist is the only
 * shape that cannot be argued past: one to nine lowercase path segments of alphanumerics,
 * underscore and dash, no leading slash, no dot-dot, and no character that means anything
 * to a shell, a URL, or an object-store ACL. Client filenames never come through here at
 * all.
 *
 * The final segment may carry a three- or four-character extension, because a stored
 * object is `documents/<shard>/<uuid>.<ext>` - the only dot in a permitted key, always
 * written by this codebase rather than derived from an upload.
 */
const STORAGE_KEY_PATTERN =
  /^[a-z0-9_-]{1,40}(?:\/[a-z0-9_-]{1,64}){0,7}(?:\/[a-z0-9_-]{1,64}\.[a-z]{3,4})?$/;

export function assertValidStorageKey(key: StorageKey): void {
  if (!STORAGE_KEY_PATTERN.test(key) || key.includes('..')) {
    throw new InvalidStorageKeyError(key);
  }
}

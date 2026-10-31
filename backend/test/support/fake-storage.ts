import {
  StorageObjectConflictError,
  StorageObjectMissingError,
  assertValidStorageKey,
  type StorageEntry,
  type StorageKey,
  type StorageProvider,
} from '../../src/services/storage/provider.js';

/**
 * In-memory {@link StorageProvider} for service and HTTP tests.
 *
 * It is a fake of the *contract*, not of the disk: keys go through the same allowlist the
 * local-disk provider applies, so a test cannot pass by inventing a key shape production
 * would refuse. What it deliberately does not model is a filesystem - `local-disk.test.ts`
 * covers atomicity, containment and `.part` cleanup against real directories.
 */
export class FakeStorageProvider implements StorageProvider {
  readonly kind = 'local-disk' as const;

  /** Insertion order is preserved so "written then deleted" is observable. */
  readonly objects = new Map<string, Buffer>();
  readonly keysWritten: string[] = [];
  readonly keysDeleted: string[] = [];

  /** Test hook: make the row insert fail after the file was written. */
  failNextPut = false;

  put(key: StorageKey, body: Uint8Array): Promise<void> {
    assertValidStorageKey(key);
    if (this.failNextPut) {
      this.failNextPut = false;
      return Promise.reject(new Error('simulated storage failure'));
    }
    if (this.objects.has(key)) {
      return Promise.reject(new StorageObjectConflictError(key));
    }
    this.objects.set(key, Buffer.from(body));
    this.keysWritten.push(key);
    return Promise.resolve();
  }

  get(key: StorageKey): Promise<Buffer> {
    const found = this.objects.get(key);
    if (!found) return Promise.reject(new StorageObjectMissingError(key));
    return Promise.resolve(found);
  }

  exists(key: StorageKey): Promise<boolean> {
    return Promise.resolve(this.objects.has(key));
  }

  delete(key: StorageKey): Promise<void> {
    assertValidStorageKey(key);
    this.objects.delete(key);
    this.keysDeleted.push(key);
    return Promise.resolve();
  }

  list(prefix: StorageKey): Promise<readonly StorageEntry[]> {
    if (prefix.length > 0) assertValidStorageKey(prefix);
    return Promise.resolve(
      [...this.objects.entries()]
        .filter(([key]) => key === prefix || key.startsWith(`${prefix}/`))
        .map(([key, body]) => ({ key, sizeBytes: body.length, lastModifiedMs: Date.now() }))
        .sort((a, b) => (a.key < b.key ? -1 : 1)),
    );
  }
}

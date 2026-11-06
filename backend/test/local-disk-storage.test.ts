import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  InvalidStorageKeyError,
  StorageObjectConflictError,
  StorageObjectMissingError,
  assertValidStorageKey,
} from '../src/services/storage/provider.js';
import { documentStorageKey } from '../src/services/storage/index.js';
import {
  createLocalDiskStorage,
  ensureStorageRoot,
  probeStorageRoot,
} from '../src/services/storage/local-disk.js';

/**
 * The local-disk provider, against real temporary directories.
 *
 * This is the file that earns the "private storage" requirement: a key is checked before
 * it can reach the filesystem, a write is atomic, and nothing the caller names ever
 * becomes part of a path. A fake cannot prove any of that, which is why these tests use
 * `fs` and not the in-memory provider.
 */

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'rh-sti-storage-'));
  await ensureStorageRoot(root);
});

// Without this, every test leaves its directory behind in the system temp folder forever.
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 2 });
});

function storage() {
  return createLocalDiskStorage({ root });
}

/** Recursive listings, normalised to forward slashes so the assertions are platform-neutral. */
async function names(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true });
  return entries.map((entry) => String(entry).split(/[\\/]/u).join('/'));
}

describe('storage key allowlist', () => {
  it('accepts the keys this system actually generates', () => {
    const key = documentStorageKey(randomUUID(), 'jpg');
    expect(() => assertValidStorageKey(key)).not.toThrow();
    expect(key).toMatch(/^documents\/[0-9a-f]{2}\/[0-9a-f-]{36}\.jpg$/);
  });

  it('rejects traversal, absolute paths and shell metacharacters', () => {
    for (const key of [
      '../../etc/passwd',
      'documents/../../secret.jpg',
      '/etc/passwd',
      'C:\\windows\\system32\\config\\sam',
      'documents/1b/uuid.jpg;rm -rf /',
      'documents/1b/<script>.jpg',
      'documents/1b/two.dots.jpg',
      'DOCUMENTS/1b/x.jpg',
      'documents/',
      '',
    ]) {
      expect(() => assertValidStorageKey(key), `should reject ${JSON.stringify(key)}`).toThrow(
        InvalidStorageKeyError,
      );
    }
  });

  it('refuses to write a traversal key even though the root would contain it', async () => {
    await writeFile(join(root, 'outside.txt'), 'not for the api');
    await expect(storage().put('documents/../outside.txt', Buffer.from('x'))).rejects.toThrow(
      InvalidStorageKeyError,
    );
    expect((await readFile(join(root, 'outside.txt'), 'utf8')).trim()).toBe('not for the api');
  });
});

describe('local-disk provider', () => {
  it('stores bytes under the key and reads them back unchanged', async () => {
    const key = documentStorageKey(randomUUID(), 'png');
    const body = Buffer.from('a fake but complete png');

    await storage().put(key, body);

    expect(await storage().get(key)).toEqual(body);
    expect(await storage().exists(key)).toBe(true);
  });

  it('writes each object to its own shard directory', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    await storage().put(key, Buffer.from('x'));

    expect(await names(root)).toContain(key);
  });

  it('never leaves a .part file behind after a successful write', async () => {
    await storage().put(documentStorageKey(randomUUID(), 'jpg'), Buffer.from('x'));
    expect((await names(root)).some((name) => name.endsWith('.part'))).toBe(false);
  });

  it('refuses to overwrite an existing key', async () => {
    const provider = storage();
    const key = documentStorageKey(randomUUID(), 'jpg');
    await provider.put(key, Buffer.from('first'));

    await expect(provider.put(key, Buffer.from('second'))).rejects.toThrow(
      StorageObjectConflictError,
    );
    expect(await provider.get(key)).toEqual(Buffer.from('first'));
  });

  it('reports a missing object as a typed error, not as undefined', async () => {
    await expect(storage().get(documentStorageKey(randomUUID(), 'jpg'))).rejects.toThrow(
      StorageObjectMissingError,
    );
  });

  it('deletes idempotently', async () => {
    const provider = storage();
    const key = documentStorageKey(randomUUID(), 'jpg');
    await provider.put(key, Buffer.from('x'));

    await provider.delete(key);
    await provider.delete(key);

    expect(await provider.exists(key)).toBe(false);
  });

  it('lists every object under a prefix and reports its size and age', async () => {
    const provider = storage();
    const keys = [randomUUID(), randomUUID()].map((id) => documentStorageKey(id, 'jpg'));
    for (const key of keys) await provider.put(key, Buffer.from('12345'));

    const entries = await provider.list('documents');

    expect(entries.map((entry) => entry.key).sort()).toEqual([...keys].sort());
    expect(entries.every((entry) => entry.sizeBytes === 5)).toBe(true);
    expect(entries.every((entry) => entry.lastModifiedMs !== null)).toBe(true);
  });

  it('ignores an in-flight .part file when listing', async () => {
    const directory = join(root, 'documents', '9a');
    await ensureStorageRoot(directory);
    await writeFile(join(directory, 'unfinished.1234.part'), 'partial');

    expect(await storage().list('documents')).toHaveLength(0);
  });
});

describe('readiness probe', () => {
  it('says ok for a directory it can write to', async () => {
    expect(await probeStorageRoot(root)).toBe('ok');
  });

  it('says missing before the directory exists, and creates it on demand', async () => {
    const fresh = join(root, 'not-yet');
    expect(await probeStorageRoot(fresh)).toBe('missing');

    await ensureStorageRoot(fresh);
    expect(await probeStorageRoot(fresh)).toBe('ok');
  });

  it('says not_writable when the path is a file, not a directory', async () => {
    const asFile = join(root, 'is-a-file');
    await writeFile(asFile, 'x');

    expect(await probeStorageRoot(asFile)).toBe('not_writable');
  });

  it('leaves no probe file behind', async () => {
    await probeStorageRoot(root);
    expect((await names(root)).some((name) => name.startsWith('.probe-'))).toBe(false);
  });
});

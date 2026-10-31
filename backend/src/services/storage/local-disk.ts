import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

import {
  InvalidStorageKeyError,
  StorageObjectConflictError,
  StorageObjectMissingError,
  assertValidStorageKey,
  type StorageEntry,
  type StorageKey,
  type StorageProvider,
} from './provider.js';

/**
 * Local-disk implementation of {@link StorageProvider}.
 *
 * The root is a private directory (default `backend/storage/uploads`, git-ignored, and
 * refused at boot if it points inside `frontend/`). Nothing serves it over HTTP: the only
 * way bytes leave this provider is the authorised streaming endpoint, which reads through
 * this interface. That is what makes the "never expose a public URL" requirement a
 * property of the code rather than of the web-server configuration.
 *
 * Writes go to a `.part` file and are published with `rename`, which is atomic within one
 * filesystem. A crash therefore leaves either the old state or the new file, never a
 * half-written photo that a reviewer might open.
 */
export type LocalDiskStorageOptions = {
  /** Private directory that holds stored objects. */
  readonly root: string;
};

type NodeError = Error & { code?: string };

function isNotFound(error: unknown): boolean {
  return (error as NodeError)?.code === 'ENOENT';
}

export function createLocalDiskStorage(options: LocalDiskStorageOptions): StorageProvider {
  // Resolved once. A relative root would silently follow whatever directory the process
  // happened to start in, so the factory always passes an absolute path.
  const root = resolve(options.root);

  function pathFor(key: StorageKey): string {
    assertValidStorageKey(key);
    const absolute = resolve(root, key);
    // Second guard, after the key allowlist: whatever the platform does with separators,
    // the resolved path has to stay under the root.
    if (absolute !== root && !absolute.startsWith(root + sep)) {
      throw new InvalidStorageKeyError(key);
    }
    return absolute;
  }

  async function ensureDirectory(directory: string): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }

  async function exists(absolutePath: string): Promise<boolean> {
    try {
      await stat(absolutePath);
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  return {
    kind: 'local-disk',

    async put(key, body) {
      const absolute = pathFor(key);
      await ensureDirectory(dirname(absolute));

      if (await exists(absolute)) {
        throw new StorageObjectConflictError(key);
      }

      const temporary = `${absolute}.${randomUUID().slice(0, 8)}.part`;
      try {
        // `wx` so a stale temporary from a crashed request cannot be reused.
        await writeFile(temporary, body, { flag: 'wx', mode: 0o600 });
        await rename(temporary, absolute);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    },

    async get(key) {
      try {
        return await readFile(pathFor(key));
      } catch (error) {
        if (isNotFound(error)) throw new StorageObjectMissingError(key);
        throw error;
      }
    },

    async exists(key) {
      return exists(pathFor(key));
    },

    async delete(key) {
      await rm(pathFor(key), { force: true });
    },

    async list(prefix) {
      if (prefix.length > 0) assertValidStorageKey(prefix);
      const start = prefix.length > 0 ? resolve(root, prefix) : root;
      const entries: StorageEntry[] = [];

      async function walk(directory: string): Promise<void> {
        let names;
        try {
          names = await readdir(directory);
        } catch (error) {
          if (isNotFound(error)) return;
          throw error;
        }

        for (const name of names) {
          const child = join(directory, name);
          const info = await stat(child).catch(() => null);
          if (!info) continue;
          if (info.isDirectory()) {
            await walk(child);
            continue;
          }
          // An in-flight `.part` is not a stored object; the sweep must not report it.
          if (!info.isFile() || name.endsWith('.part')) continue;

          const key = child.slice(root.length + 1).split(sep).join('/');
          if (key.length > 0) {
            entries.push({ key, sizeBytes: info.size, lastModifiedMs: info.mtimeMs });
          }
        }
      }

      await walk(start);
      return entries.sort((a, b) => (a.key < b.key ? -1 : 1));
    },
  };
}

/**
 * Creates the directory before the first request could need it, so a cold server with an
 * empty storage volume reports "ready" instead of failing the first upload.
 */
export async function ensureStorageRoot(root: string): Promise<void> {
  await mkdir(resolve(root), { recursive: true, mode: 0o700 });
}

/**
 * Readiness probe: the directory must exist and be writable. `EACCES` on a mounted volume
 * is the realistic failure here, and it is reported instead of being discovered by a
 * student mid-application.
 */
export async function probeStorageRoot(root: string): Promise<'ok' | 'not_writable' | 'missing'> {
  const absolute = resolve(root);
  try {
    const info = await stat(absolute);
    if (!info.isDirectory()) return 'not_writable';
    const probe = `.probe-${randomUUID().slice(0, 8)}`;
    const probePath = join(absolute, probe);
    await writeFile(probePath, 'probe', { flag: 'wx' });
    await rm(probePath, { force: true });
    return 'ok';
  } catch (error) {
    if (isNotFound(error)) return 'missing';
    return 'not_writable';
  }
}

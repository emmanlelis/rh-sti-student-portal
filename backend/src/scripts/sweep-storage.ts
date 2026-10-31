import { storageRoot } from '../config/env.js';
import { logger } from '../config/logger.js';
import { getKnex, isDatabaseConfigured } from '../db/connection.js';
import { DOCUMENTS_STORAGE_PREFIX, createStorageProvider } from '../services/storage/index.js';

/**
 * Finds stored files that no database row describes.
 *
 * An upload writes the file first and inserts the row second, so a process killed between
 * those two steps leaves bytes nothing points at. The documents service deletes the file for
 * every failure it can observe; this command catches the one a crash can survive.
 *
 * It asks the StorageProvider for a listing rather than reading the directory, so the same
 * command works against an object store later. Dry run by default; `--apply` deletes.
 *
 * A file younger than the grace period is skipped: an upload in flight has bytes on disk a
 * moment before its row exists, and deleting during that window would lose a student's
 * photo. A backend that cannot report a modification time is never deleted from.
 */

const GRACE_MS = 15 * 60_000;

type DocumentKeyRow = { readonly storage_key: string };

async function main(): Promise<number> {
  if (!isDatabaseConfigured()) {
    console.error('DATABASE_URL is not set; the sweep cannot know which keys are referenced.');
    return 1;
  }

  const apply = process.argv.includes('--apply');
  const storage = createStorageProvider();

  const [entries, rows] = await Promise.all([
    storage.list(DOCUMENTS_STORAGE_PREFIX),
    getKnex()('student_documents')
      .select('storage_key')
      .then((result) => result as DocumentKeyRow[]),
  ]);

  const referenced = new Set(rows.map((row) => row.storage_key));
  const cutoff = Date.now() - GRACE_MS;

  const orphans = entries.filter(
    (entry) =>
      !referenced.has(entry.key) && entry.lastModifiedMs !== null && entry.lastModifiedMs < cutoff,
  );
  const protectedEntries = entries.filter(
    (entry) => !referenced.has(entry.key) && !orphans.includes(entry),
  );

  logger.info(
    {
      storageRoot,
      storedFiles: entries.length,
      documentRows: rows.length,
      orphans: orphans.length,
      // Unreferenced but too young to call dead, or from a backend that cannot say when
      // it was written. Reported, never deleted.
      skipped: protectedEntries.length,
    },
    'Storage sweep findings.',
  );

  for (const entry of orphans) {
    logger.info({ key: entry.key, sizeBytes: entry.sizeBytes }, 'Orphaned stored file.');
  }

  if (orphans.length === 0) return 0;
  if (!apply) {
    logger.warn('Dry run. Re-run with --apply to delete the files listed above.');
    return 0;
  }

  for (const entry of orphans) await storage.delete(entry.key);
  logger.info({ deleted: orphans.length }, 'Deleted orphaned files.');
  return 0;
}

void main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    logger.error({ err: error }, 'Storage sweep failed.');
    process.exit(1);
  },
);

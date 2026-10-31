import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Where the live suite lets the local-disk provider write real photographs.
 *
 * One constant, imported by both the vitest config that injects `STORAGE_DIR` and the global
 * setup that wipes it, so the directory that gets deleted is always the directory that gets
 * used - and never `backend/storage/uploads`, which holds a developer's own uploads.
 */
export const INTEGRATION_STORAGE_DIR = join(tmpdir(), 'rh-sti-integration-storage');

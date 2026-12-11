import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Where the RFID suite lets the local-disk provider write real photographs.
 *
 * Its own directory rather than the shared suite's: `test-integration/support/global-setup.ts`
 * wipes `rh-sti-integration-storage` before and after every run of *that* project, and a
 * deactivation fixture here uploads bytes it still needs while its own file is asserting about
 * them. Same rule as the database - two projects that disagree about reset must not share a
 * directory either.
 */
export const RFID_STORAGE_DIR = join(tmpdir(), 'rh-sti-rfid-integration-storage');

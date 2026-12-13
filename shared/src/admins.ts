/**
 * The office's own accounts, in the words both halves of the system use.
 *
 * The API's status verb and the screen's button label have to agree on the same two words, and the
 * screen is a different package from the route. That is the whole reason this file exists: a
 * `disabled` spelled `deactivated` on one side would be a request the office cannot make twice,
 * since the second one arrives as a validation failure rather than as a restatement.
 *
 * The words describe the *account*, not the person, and they are the only administrator vocabulary
 * shared across the packages. Everything else about an account - its name, whether a device is
 * bound to it - travels as the row the read surface returns.
 */

/**
 * `disabled` is the account shut off: its login refuses, its open sessions are revoked, and its
 * refresh cookie stops minting tokens. `active` is the only word that puts it back, which is why
 * there is no separate `restore` verb to keep in step with it - and why both guards in
 * `modules/users/admin-accounts.ts` are about reaching `disabled`.
 */
export const ADMINISTRATOR_STATUSES = ['active', 'disabled'] as const;
export type AdministratorStatus = (typeof ADMINISTRATOR_STATUSES)[number];

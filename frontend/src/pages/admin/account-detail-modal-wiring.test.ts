import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The window that opens over one row.
 *
 * Which fields a sign-up has, which decisions a section offers and what a confirmation says are all
 * rules that live in model files and get tested there. What cannot be seen from there is the wiring,
 * and this page has more of it than it used to: the buttons moved out of the rows into a window that
 * fetches a second read, and a move like that can go wrong in ways no unit test watches - a button
 * left behind on the row, the window showing one student while mutating another, a decision that
 * commits and leaves the panel open with the previous answer still typed in it. Those are JSX edits,
 * so the source is read as text.
 *
 * The same kind of mistake is what the second half of this file holds against. On 2026-11-30 the owner
 * ruled that this window ends an account by hiding it, and that the erasure belongs to the Recently
 * Deleted shelf instead - so the pin worth having is that a control the ruling removed is not merely
 * re-labelled here but gone, imports and all. The picture added the same day is the other half: which
 * of a student's two photographs reaches the screen is a one-line difference in JSX and the whole
 * difference between the face they chose and the one the card was printed from.
 */

const PAGE = readFileSync(new URL('./AccountManagementPage.tsx', import.meta.url), 'utf8');
const ACCOUNT_HOOKS = readFileSync(
  new URL('../../features/accounts/use-accounts.ts', import.meta.url),
  'utf8',
);
/** The click handlers as one line each, so the order of their statements is what is asserted. */
const FLAT = PAGE.replace(/\s+/g, ' ');

/** How many times a source says a string - two buttons is a different claim from one. */
function countOf(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

/** One top-level component, from its signature to the next declaration after it. */
function bodyOf(name: string): string {
  const start = PAGE.indexOf(`function ${name}(`);
  expect(start, `no component named ${name}`).toBeGreaterThan(-1);
  const rest = PAGE.slice(start + 1);
  const end = rest.search(/\nfunction /);
  return end === -1 ? rest : rest.slice(0, end);
}

describe('what the row keeps', () => {
  it('offers one control, and it opens the window', () => {
    const row = bodyOf('AccountRow');

    expect(row).toContain('onClick={onOpen}');
    expect(row).toContain('View request');
    expect(row).toContain('aria-label={`Open the registration of ${name}, ${item.studentNumber}`}');
  });

  it('holds no decision of its own', () => {
    // The point of the move: Approve and Reject should not be reachable from a row that shows three
    // facts. `actionButton` is the styling every decision button uses, so its absence is the check
    // that none of them stayed behind - not even one.
    const row = bodyOf('AccountRow');

    expect(row).not.toContain('actionButton(');
    expect(row).not.toContain('actionsFor(');
    expect(row).not.toContain('canResetPassword');
    expect(row).not.toContain('deletableAccount');
    expect(row).toContain('<button');
    expect(row.match(/<button/g)?.length).toBe(1);
  });

  it('still carries the identity the list row has', () => {
    const row = bodyOf('AccountRow');

    expect(row).toContain('{item.studentNumber}');
    expect(row).toContain('{item.email ??');
  });
});

describe('the window', () => {
  it('opens over exactly one student and is announced as a dialog', () => {
    expect(FLAT).toContain('{openFor ? ( <AccountDetailModal item={openFor}');

    const modal = bodyOf('AccountDetailModal');
    expect(modal).toContain('role="dialog"');
    expect(modal).toContain('aria-modal="true"');
    expect(modal).toContain('aria-labelledby="account-detail-title"');
    expect(modal).toContain('tabIndex={-1}');
  });

  it('asks for the record behind the row rather than reading the page cache', () => {
    // The list row cannot answer this; a second read is the whole cost of the feature.
    const modal = bodyOf('AccountDetailModal');

    expect(modal).toContain('const record = useAccountRecord(item.id);');
    expect(modal).toContain('registrationRows(record.data, item.email)');
  });

  it('takes the login from the row it was opened from', () => {
    // `item.email` is the list row and `record` is the detail read, which holds only the school's own
    // correspondence address. Swapping them prints "Not on file" over the address the student signed
    // up with, which is the one fact a verification is most likely to want.
    expect(bodyOf('AccountDetailModal')).toContain('item.email');
    expect(bodyOf('AccountDetailModal')).not.toContain('record.data.schoolEmail');
  });

  it('states the decision it is loading or failed to load', () => {
    const modal = bodyOf('AccountDetailModal');

    expect(modal).toContain('record.isLoading ?');
    expect(modal).toContain('record.isError ?');
    expect(modal).toContain('<ErrorPanel error={record.error} context="this registration" />');
  });

  it('closes from the three ways a window is closed, all through the page', () => {
    const modal = bodyOf('AccountDetailModal');

    expect(modal).toContain("if (event.key === 'Escape') onClose();");
    // A click that began on a button and drifted onto the backdrop must not be a dismiss.
    expect(FLAT).toContain(
      'onMouseUp={(event) => { if (event.target === event.currentTarget) onClose(); }}',
    );
    expect(PAGE).toContain('onClose={closePanels}');
  });

  it('closes a stale window before opening the next one', () => {
    // Two rows, one window: whatever was half-confirmed on the first student cannot be allowed to
    // commit against the second.
    expect(FLAT).toContain(
      'setTarget(null); setResetting(false); setDeleting(false); setOpenFor(item);',
    );
  });
});

describe('the decisions inside the window', () => {
  it('draws the buttons the section and the status allow', () => {
    const modal = bodyOf('AccountDetailModal');

    expect(modal).toContain('const actions = actionsFor(item);');
    expect(modal).toContain('const resettable = canResetPassword(section);');
    expect(modal).toContain('const deletable = deletableAccount(item);');
  });

  it('says so when it has nothing to offer', () => {
    // A row with no account has no buttons at all now that they are not beside the note; an empty
    // strip under the details would read as a window that failed to draw them.
    expect(FLAT).toContain('{actions.length === 0 && !resettable && !deletable ? (');
    expect(FLAT).toContain("{noteFor(item) ?? 'No decision is offered here.'}");
  });

  it('confirms each one in a panel that names the student', () => {
    const modal = bodyOf('AccountDetailModal');

    expect(modal).toContain('{targeted.label} {name} ({item.studentNumber})?');
    expect(modal).toContain('<PasswordResetPanel');
    expect(modal).toContain('{DELETE_CONSEQUENCE}');
    expect(modal).toContain('{pending ?');
  });

  it('commits against the student the window is showing', () => {
    // Every mutation now runs without an `item` handed to it by the row that was clicked, so each one
    // resolves the target from the open window. Three handlers - verdict, secret, withdrawal - three
    // reads. The fourth that stood here was the erasure, which this screen no longer offers.
    expect(PAGE.match(/const item = openFor;/g)?.length).toBe(3);
  });

  it('closes the window before it reports the result', () => {
    // The notice lives on the list behind, and the panels live in here. A success that only reset the
    // panel would leave a confirmation reading "Verify Dana?" over a verdict already given, with a
    // second click available in it. The leading brace is what separates these three success handlers
    // from the section click, which also closes and then clears.
    expect(FLAT.match(/\{ closePanels\(\); setNotice\(/g)?.length).toBe(3);
  });
});

describe('the one ending this screen offers', () => {
  const modal = bodyOf('AccountDetailModal');

  it('withdraws rather than destroys', () => {
    // The owner's ruling of 2026-11-30: the button in this strip closes a login and hides a roster row,
    // and the two moves that can follow belong to the shelf the withdrawal writes. So the confirmation
    // says what stays on file and where the undo is, instead of promising an ending.
    expect(modal).toContain('const deletable = deletableAccount(item);');
    expect(countOf(modal, '{deletable ? (')).toBe(1);
    expect(modal).toContain('aria-label={`Delete the account of ${name}, ${item.studentNumber}`}');
    expect(modal).toContain('{DELETE_CONSEQUENCE}');
    expect(FLAT).toContain(
      'Restore brings the login back, and Delete forever erases the student with the filings',
    );
    expect(modal).toContain('<ErrorPanel error={deleteError} context="the deletion" />');
    expect(modal).toContain('{deletePending ?');
  });

  it('holds no trace of the erasure, not even its import', () => {
    // A button struck from the JSX whose hook, consequence and notice builder are still imported is a
    // screen that reaches `/purge` from somewhere a reader cannot see in the markup. `setPurging` and
    // `onPurgeStart` are the state and the handler the panel needed, so their absence is the check that
    // the whole branch left and not only its visible half.
    expect(PAGE).not.toContain('onPurgeStart');
    expect(PAGE).not.toContain('purgePending');
    expect(PAGE).not.toContain('useAccountPurge');
    expect(PAGE).not.toContain('useAccountRestore');
    expect(PAGE).not.toContain('PURGE_CONSEQUENCE');
    expect(PAGE).not.toContain('purgeNotice');
    expect(PAGE).not.toContain('setPurging');

    // The words appear twice in the file, and both readings are prose rather than a control: the module
    // comment that records the ruling, and the sentence inside the delete confirmation pointing the
    // operator at the shelf. A third is a button someone added back, and `onDeleteStart` is the click a
    // withdrawal has to be the only owner of.
    expect(PAGE).toContain(
      'Both of the moves that follow, Restore and Delete forever, belong to that shelf',
    );
    expect(FLAT.match(/Delete forever/g)?.length).toBe(2);
    expect(countOf(modal, 'onClick={onDeleteStart}')).toBe(1);
  });

  it('asks the route that hides, on the student the window is showing', () => {
    // The strip lost the erasure, so what is worth holding is that the withdrawal kept the bare
    // `DELETE /students/:id` rather than following the button it replaced onto the `/purge` path.
    expect(ACCOUNT_HOOKS).toContain('apiDelete(`/api/v1/students/${studentId}`)');
    expect(PAGE).not.toContain('/purge');
    expect(FLAT).toContain('deletion.mutate( { studentId: item.id },');
  });

  it('holds one open panel at a time', () => {
    // Three panels in one window, so each start closes the others: two confirmations open at once would
    // be two different acts on the same student on one screen.
    expect(FLAT).toContain(
      'onResetStart={() => { decision.reset(); setTarget(null); deletion.reset(); setDeleting(false); reset.reset(); setResetting(true);',
    );
    expect(FLAT).toContain(
      'onDeleteStart={() => { decision.reset(); setTarget(null); reset.reset(); setResetting(false); deletion.reset(); setDeleting(true);',
    );
  });
});

describe('the picture beside the name', () => {
  const photo = bodyOf('ProfilePhotograph');

  it('is the student profile picture, not the one an ID is printed from', () => {
    // The owner asked for the picture the student set on their own profile. That is `profilePhoto` on the
    // roster row this window already reads; the card photograph comes in with an application, so a
    // student who never filed one would have nothing to draw - and the face the office judges would be
    // the one the desk cropped for printing.
    const modal = bodyOf('AccountDetailModal');

    expect(modal).toContain('<ProfilePhotograph');
    expect(modal).toContain('path={record.data?.profilePhoto?.contentPath ?? null}');
    expect(modal).toContain('pending={record.isPending}');
    expect(PAGE).not.toContain('documents');
  });

  it('fetches the bytes through the authorized read instead of putting the path in a src', () => {
    // `contentPath` is an API route behind a bearer header and an ownership check, not a URL: a raw
    // `src` would render an empty frame for every student on the roster.
    expect(photo).toContain('useDocumentObjectUrl(path)');
    expect(photo).toContain('<img src={url}');
    expect(photo).toContain('alt={`Photograph of ${name}`}');
  });

  it('leaves the frame empty while the record is being read', () => {
    // "No photo" written over a student whose profile has not been fetched yet is a statement about a
    // record nobody has looked at, so the caption waits for the read to answer.
    expect(photo).toContain('{!url && !pending ? (');
    expect(photo).toContain('No photo');
    expect(countOf(bodyOf('AccountDetailModal'), '<ProfilePhotograph')).toBe(1);
  });
});

/**
 * The same face, one level up.
 *
 * On 2026-12-01 the owner asked for the picture on the row as well, which moves the avatar from a window
 * that reads one student to a list that shows twenty at a time - and a list is where a per-row detail
 * fetch is easy to write by accident. Two things are pinned that the modal never needed: that the row's
 * picture comes from the row's own data, and that a student with nothing to draw still gets a token
 * instead of an empty circle.
 */
describe('the face on the row itself', () => {
  const row = bodyOf('AccountRow');
  const avatar = bodyOf('RowAvatar');

  it('draws an avatar from the page row, not from a record read per row', () => {
    // `useAccountRecord` is the second read the window makes. On a row it would be one request per
    // student, per 20-second poll, for a picture the list already carries - and the roster of a whole
    // programme is not a screen that gets to do that.
    expect(row).toContain('<RowAvatar item={item} name={name} />');
    expect(countOf(row, '<RowAvatar')).toBe(1);
    expect(avatar).toContain('useDocumentObjectUrl(item.profilePhoto?.contentPath ?? null)');
    expect(row).not.toContain('useAccountRecord');
    expect(avatar).not.toContain('useAccountRecord');
  });

  it('reads the picture the student chose, not the photograph a card is printed from', () => {
    // Two photographs exist for a student who has filed an application, and the office asked for the
    // profile one. `profilePhoto` is the only picture on the list row, so the row cannot reach the other
    // even by mistake - which is what this pins against, since the card desk renders both.
    expect(avatar).toContain('item.profilePhoto');
    expect(PAGE).not.toContain('documents');
  });

  it('takes the bytes through the authorized read rather than putting the path in a src', () => {
    expect(avatar).toContain('<img src={url}');
    expect(avatar).toContain('alt={`Photograph of ${name}`}');
    expect(avatar).toContain('className="size-full object-cover"');
  });

  it('answers the student with no picture with their initials', () => {
    // A roster of a class list is mostly students who never uploaded one. An empty circle reads as a
    // picture that failed to load; the two letters of the name they signed up with read as a row.
    expect(avatar).toContain('{url ? (');
    expect(avatar).toContain('{avatarInitials(item)}');
    expect(avatar).toContain('<span aria-hidden="true"');
  });
});

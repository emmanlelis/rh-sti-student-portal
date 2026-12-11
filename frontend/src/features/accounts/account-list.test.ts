import { STUDENT_ACCOUNT_STATUSES } from '@rh-sti/shared';
import { describe, expect, it } from 'vitest';

import {
  ACCOUNT_SECTIONS,
  DELETE_CONSEQUENCE,
  PURGE_CONSEQUENCE,
  accountSection,
  actionsFor,
  avatarInitials,
  buildAccountQuery,
  cardlessCount,
  cardlessEmpty,
  deletableAccount,
  displayName,
  noteFor,
  purgeNotice,
} from './account-list';
import type { WireAccountItem, WireAccountPurgeResult } from './types';

/**
 * The rules the Account management screen acts on, tested as data.
 *
 * There is no browser in this suite. What is tested here is the three decisions that would
 * otherwise be invisible until someone clicked: what goes into the query string, which row
 * offers which decision, and what a confirmation promises the student.
 */

function item(overrides: Partial<WireAccountItem> = {}): WireAccountItem {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    studentNumber: '2026-00042',
    firstName: 'Maria',
    middleName: 'Dimaandal',
    lastName: 'Santos',
    course: 'BS Information Technology',
    yearLevel: '3',
    email: 'maria@rh-sti.edu.ph',
    isActive: true,
    accountStatus: 'pending',
    profilePhoto: null,
    createdAt: '2026-11-12T00:00:00.000Z',
    ...overrides,
  };
}

describe('the query string the roster is read with', () => {
  it('always asks for a page, even with no filters', () => {
    expect(buildAccountQuery({ page: 1 })).toBe('page=1&perPage=20');
  });

  it('leaves a blank search and an "any" filter out of the request entirely', () => {
    // Sending `search=` would trip the schema's minimum length, and `accountStatus=` would be
    // read as an empty status - both a 422 for a screen state that means "no filter".
    const query = buildAccountQuery({ page: 2, search: '   ', accountStatus: '' });

    expect(query).toBe('page=2&perPage=20');
  });

  it('trims what the administrator typed before sending it', () => {
    expect(buildAccountQuery({ page: 1, search: '  maria  ' })).toBe(
      'page=1&perPage=20&search=maria',
    );
  });

  it('carries a search and a status filter together', () => {
    const query = new URLSearchParams(
      buildAccountQuery({ page: 3, search: 'a', accountStatus: 'pending' }),
    );

    expect([...query].map(([key, value]) => `${key}=${value}`)).toEqual([
      'page=3',
      'perPage=20',
      'search=a',
      'accountStatus=pending',
    ]);
  });

  it('keeps a character that means something else in a query string inside the value', () => {
    const query = buildAccountQuery({ page: 1, search: 'reyes&lim' });

    expect(query).toContain('search=reyes%26lim');
    expect(new URLSearchParams(query).get('search')).toBe('reyes&lim');
    expect(query.split('&')).toHaveLength(3);
  });

  it('asks the card question with the one word the API accepts', () => {
    expect(buildAccountQuery({ page: 1, card: 'none' })).toBe('page=1&perPage=20&card=none');
  });

  it('sends nothing at all for a toggle in its off position', () => {
    // `card=` is the 422 that `accountStatus=` is: an empty value is the screen saying "not asking",
    // and the schema's enum has no empty member to answer it with.
    expect(buildAccountQuery({ page: 1, card: '' })).toBe('page=1&perPage=20');
  });

  it('carries the toggle inside the section and the search already open', () => {
    // The owner's ruling of 2026-11-28: the card question composes with every section rather than
    // standing beside them, so one request answers "which verified students still need a card".
    const query = new URLSearchParams(
      buildAccountQuery({ page: 2, search: 'reyes', accountStatus: 'verified', card: 'none' }),
    );

    expect([...query].map(([key, value]) => `${key}=${value}`)).toEqual([
      'page=2',
      'perPage=20',
      'search=reyes',
      'accountStatus=verified',
      'card=none',
    ]);
  });
});

describe('the card toggle says', () => {
  it('the count the same request already answered with', () => {
    // No second query for a number: `total` describes the filtered set, so the figure beside the
    // button cannot disagree with the rows underneath it.
    expect(cardlessCount(0)).toBe('0 students without a card');
    expect(cardlessCount(1)).toBe('1 student without a card');
    expect(cardlessCount(1240)).toBe('1240 students without a card');
  });

  it('what emptied the list when the card filter is the thing that did it', () => {
    // The section's own sentence would blame the account status for a list the toggle narrowed to
    // nothing, and the search belongs in the copy because the three questions are ANDed.
    expect(cardlessEmpty('')).toBe('Everyone in this list already holds one.');
    expect(cardlessEmpty('reyes')).toBe('Nothing matching "reyes" is waiting for a card.');
  });
});

describe('the name an administrator reads', () => {
  it('is first and last, the way the office writes it', () => {
    expect(displayName(item({ firstName: 'Ana', middleName: 'Reyes', lastName: 'Marcos' }))).toBe(
      'Ana Marcos',
    );
  });

  it('does not invent a name when the middle column is empty', () => {
    expect(displayName(item({ middleName: null }))).toBe('Maria Santos');
  });
});

describe('the letters an avatar falls back to', () => {
  it('takes one from each of the two names the row prints', () => {
    expect(avatarInitials(item({ firstName: 'Maria', lastName: 'Santos' }))).toBe('MS');
  });

  it('ignores the middle name, which is not on the row either', () => {
    expect(avatarInitials(item({ middleName: 'Dimaandal Reyes' }))).toBe('MS');
  });

  it('upper-cases what a student typed in lower case', () => {
    expect(avatarInitials(item({ firstName: 'juan', lastName: 'reyes' }))).toBe('JR');
  });

  it('gives one letter to the roster row typed in with a single name', () => {
    // A blank part contributes nothing rather than the space it is made of, and two blanks are an
    // empty string the component draws as an empty circle - which is the honest answer.
    expect(avatarInitials(item({ lastName: '' }))).toBe('M');
    expect(avatarInitials(item({ firstName: '   ', lastName: '\t' }))).toBe('');
  });
});

describe('which rows offer a decision', () => {
  it('offers Verify, Reject and Disable to an account nobody has decided on', () => {
    // An unverified sign-up can still sign in and edit its own application, so refusing it is
    // not the only way to stop a fake one.
    expect(actionsFor(item({ accountStatus: 'pending' })).map((action) => action.status)).toEqual([
      'verified',
      'rejected',
      'disabled',
    ]);
  });

  it('offers Disable to an account that was already verified', () => {
    const actions = actionsFor(item({ accountStatus: 'verified' }));

    expect(actions.map((action) => action.status)).toEqual(['disabled']);
    expect(actions[0]?.label).toBe('Disable');
  });

  it('offers Verify and Disable to a rejected account, so a corrected number does not need a second signup', () => {
    const actions = actionsFor(item({ accountStatus: 'rejected' }));

    expect(actions.map((action) => action.status)).toEqual(['verified', 'disabled']);
    expect(actions[0]?.label).toBe('Verify');
  });

  it('offers one way out of a disabled account, and it is the verb that opens the login', () => {
    const actions = actionsFor(item({ accountStatus: 'disabled' }));

    // Not a second endpoint and not a checkbox: the lock is derived from the status, so the
    // restore is an ordinary verification wearing a different label.
    expect(actions.map((action) => action.status)).toEqual(['verified']);
    expect(actions[0]?.label).toBe('Restore access');
  });

  it('does not offer Reject to a disabled account, because rejecting it would undo the disable', () => {
    expect(
      actionsFor(item({ accountStatus: 'disabled' })).map((action) => action.status),
    ).not.toContain('rejected');
  });

  it('offers no decision button for a roster row that has no account behind it', () => {
    // Nothing to confirm, and nothing to delete either: `deletableAccount` refuses the same row,
    // because the route removes a login and finds no account to remove.
    expect(actionsFor(item({ accountStatus: null }))).toEqual([]);
  });

  it('gives every account that exists a way out of its status', () => {
    for (const accountStatus of STUDENT_ACCOUNT_STATUSES) {
      expect(actionsFor(item({ accountStatus })).length).toBeGreaterThan(0);
    }
  });

  it('only ever asks for a status the decision schema accepts', () => {
    for (const accountStatus of STUDENT_ACCOUNT_STATUSES) {
      for (const action of actionsFor(item({ accountStatus }))) {
        expect(['verified', 'rejected', 'disabled']).toContain(action.status);
      }
    }
  });

  it('says what each decision does to the student, before the click that commits', () => {
    const [verify, reject, disable] = actionsFor(item());

    expect(verify?.consequence).toContain('able to request an ID card');
    expect(reject?.consequence).toContain('not be able to request an ID card');
    expect(disable?.consequence).toContain('sign-in');
  });

  it('does not promise the disabled student is signed out at the instant the button is clicked', () => {
    // Sessions end and login is refused, but a token already handed out is verified without a
    // database read, so it keeps working until it expires. The confirmation says so.
    expect(
      actionsFor(item({ accountStatus: 'verified' })).find((action) => action.status === 'disabled')
        ?.consequence,
    ).toContain('until its access token expires');
  });
});

describe('what the screen reports after a decision', () => {
  it('names each decision in the tense the notice uses', () => {
    const byStatus = new Map<string, string>();
    for (const accountStatus of STUDENT_ACCOUNT_STATUSES) {
      for (const action of actionsFor(item({ accountStatus }))) {
        byStatus.set(`${action.status}:${action.label}`, action.completion);
      }
    }

    expect(byStatus.get('verified:Verify')).toBe('Verified');
    expect(byStatus.get('rejected:Reject')).toBe('Rejected');
    expect(byStatus.get('disabled:Disable')).toBe('Disabled');
    expect([...byStatus.values()].every((word) => /^[A-Z]\w+(ed|d)$/.test(word))).toBe(true);
  });

  it('reports the restore as the restore it was, not as a verification', () => {
    const restore = actionsFor(item({ accountStatus: 'disabled' }))[0];

    expect(restore?.completion).toBe('Restored');
    expect(restore?.consequence).toContain('sign-in opens again');
  });
});

describe('why a row has no buttons, or only the ones it has', () => {
  it('points at registration when the roster row has no account behind it', () => {
    expect(noteFor(item({ accountStatus: null }))).toContain('registers');
  });

  it('names an administrator as the reason access was disabled', () => {
    expect(noteFor(item({ accountStatus: 'disabled' }))).toContain('administrator');
  });

  it('says what a disabled student cannot do, not only what was done to them', () => {
    const note = noteFor(item({ accountStatus: 'disabled' }));

    expect(note).toContain('sign-in');
    expect(note).toContain('opens it again');
  });

  it('stays quiet for a state that needs no explanation', () => {
    expect(noteFor(item({ accountStatus: 'verified' }))).toBeNull();
  });
});

describe('which rows may be asked for outright', () => {
  it('offers deletion to every account that exists, whichever verdict it reached', () => {
    // The status says nothing about whether destruction is allowed - the five tables on file do -
    // so a policy that read the badge would hide a legal delete on one row and promise an
    // impossible one on another.
    for (const accountStatus of STUDENT_ACCOUNT_STATUSES) {
      expect(deletableAccount(item({ accountStatus })), accountStatus).toBe(true);
    }
  });

  it('refuses a roster row that has no login behind it', () => {
    expect(deletableAccount(item({ accountStatus: null }))).toBe(false);
  });

  it('decides on the account alone, because nothing else in the row is evidence', () => {
    for (const variant of [
      item({ isActive: false }),
      item({ email: null }),
      item({ course: null, yearLevel: null }),
    ]) {
      expect(deletableAccount(variant)).toBe(true);
    }

    // Not even an open login makes one deletable: `isActive` is the lock a decision set, and the
    // row without an account has never had one.
    expect(deletableAccount(item({ accountStatus: null, isActive: true }))).toBe(false);
  });

  it('states what the click costs, and where the undo lives', () => {
    // Rewritten 2026-11-30, when the owner ruled this button a soft delete. The sentence before it
    // promised destruction with no way back, which is what the route did then; saying that now would
    // frighten an operator off an act they can reverse, and staying quiet about the shelf would leave
    // them hunting Account Management for a Restore that lives on Recently Deleted.
    expect(DELETE_CONSEQUENCE).toContain('leaves this roster');
    expect(DELETE_CONSEQUENCE).toContain('Recently Deleted');
    expect(DELETE_CONSEQUENCE).toContain('restored');
    // The claim that has to survive the rewrite: the filings stay, so nothing in this sentence may
    // borrow the finality of the erasure it is not.
    expect(DELETE_CONSEQUENCE).toContain('Everything the student filed stays on file');
    expect(DELETE_CONSEQUENCE).not.toContain('cannot be undone');
    expect(DELETE_CONSEQUENCE).not.toContain('destroyed');
  });
});

describe('the erasure that takes what the student owns', () => {
  function erased(overrides: Partial<WireAccountPurgeResult> = {}): WireAccountPurgeResult {
    return {
      purged: true,
      sessionsEnded: 0,
      applications: 0,
      documents: 0,
      statusHistory: 0,
      cards: 0,
      printEvents: 0,
      replacementRequests: 0,
      rfidCards: 0,
      rfidAssignments: 0,
      visits: 0,
      gateEvents: 0,
      ...overrides,
    };
  }

  it('promises more than the delete does, and names the plastic and the passages', () => {
    // The two sentences must not be interchangeable, or the shelf's erase asks for the wider act
    // without saying so. The claim here is the one the backend implements: cards, tags, passes, taps.
    expect(PURGE_CONSEQUENCE).toContain('every record it owns');
    expect(PURGE_CONSEQUENCE).toContain('visitor passes and gate taps');
    expect(PURGE_CONSEQUENCE).not.toBe(DELETE_CONSEQUENCE);
  });

  it('is honest about the one trace that survives it', () => {
    expect(PURGE_CONSEQUENCE).toContain('Recently Deleted Accounts');
    expect(PURGE_CONSEQUENCE).not.toMatch(/restore|recover|undo it/iu);
  });

  it("reports the receipt it was handed, in the office's words", () => {
    const notice = purgeNotice(
      'Maria Santos',
      '2026-00042',
      erased({ applications: 2, cards: 1, rfidAssignments: 1, visits: 3, gateEvents: 11 }),
    );

    expect(notice).toContain('Maria Santos (2026-00042) is erased for good.');
    expect(notice).toContain('2 applications');
    expect(notice).toContain('1 ID card');
    expect(notice).toContain('1 card holder record');
    expect(notice).toContain('3 visitor passes');
    expect(notice).toContain('11 gate taps');
  });

  it('leaves out the categories the student never reached', () => {
    // Nine zeros in a sentence would read as a receipt for nothing, when the account itself is the
    // thing that was destroyed. A category at zero is a fact the notice does not need to recite.
    const notice = purgeNotice('Maria Santos', '2026-00042', erased({ applications: 1 }));

    expect(notice).toContain('1 application went with the account.');
    expect(notice).not.toContain('gate tap');
    expect(notice).not.toContain('ID card');
  });

  it('says so when the account owned nothing else at all', () => {
    const notice = purgeNotice('Maria Santos', '2026-00042', erased());

    expect(notice).toContain('The account owned no other record');
  });

  it('counts the sign-ins it ended, and says when it ended none', () => {
    expect(purgeNotice('M', '1', erased({ sessionsEnded: 0 }))).toContain('No session was open.');
    expect(purgeNotice('M', '1', erased({ sessionsEnded: 1 }))).toContain(
      '1 session was signed out.',
    );
    expect(purgeNotice('M', '1', erased({ sessionsEnded: 4 }))).toContain(
      '4 sessions were signed out.',
    );
  });

  it('still needs a login, which is the one condition it shares with the delete', () => {
    // Since 2026-11-30 the erasure is offered from the Recently Deleted Accounts shelf, where the row's
    // own `restorable` flag says whether there is a student left to erase - so `deletableAccount` no
    // longer stands behind two buttons on one strip. What has not moved is the precondition both acts
    // need, and it stays stated once here rather than re-derived per screen.
    expect(deletableAccount(item({ accountStatus: 'verified' }))).toBe(true);
    expect(deletableAccount(item({ accountStatus: null }))).toBe(false);
  });
});

describe('the sections the screen is split into', () => {
  it('holds every status the account vocabulary knows, and the roster whole', () => {
    const values = ACCOUNT_SECTIONS.map((section) => section.value);

    // Compared unordered: the sections are clicked in the order the office works through them, which is
    // not the order the shared enum lists them in.
    expect([...values].sort()).toEqual(['', ...STUDENT_ACCOUNT_STATUSES].sort());
  });

  it('is offered in the order the office reads it, under those labels', () => {
    expect(ACCOUNT_SECTIONS.map((section) => section.label)).toEqual([
      'Awaiting validation',
      'Verified',
      'Rejected',
      'Disabled',
      'All accounts',
    ]);
  });

  it('leads with the work and ends with the escape hatch', () => {
    // The queue first because it is what the desk opens this screen for; the roster whole last
    // because it is the only section that asks nothing of anyone. Which one the screen opens ON is
    // the page's claim, and `account-sections-wiring` pins it.
    expect(ACCOUNT_SECTIONS[0]?.value).toBe('pending');
    expect(ACCOUNT_SECTIONS.at(-1)?.value).toBe('');
  });

  it('calls an unknown section the roster whole, whichever order the bar is in', () => {
    expect(accountSection('no-such-status' as never).label).toBe('All accounts');
  });

  it('says what each list holds, because the dropdown that used to say it is gone', () => {
    for (const section of ACCOUNT_SECTIONS) {
      expect(section.blurb.trim().length).toBeGreaterThan(0);
    }
  });

  it('names the section a screen has to repeat back', () => {
    // The empty list and the line under the bar both read the active section from here, so the copy and
    // the button cannot drift into two different words for one list.
    expect(accountSection('pending').label).toBe('Awaiting validation');
    expect(accountSection('').label).toBe('All accounts');
  });
});

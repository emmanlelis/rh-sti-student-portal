import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  RFID_ASSIGNMENT_STATUSES,
  RFID_CARD_STOCK_STATUSES,
  STUDENT_NUMBER_MESSAGE,
} from '@rh-sti/shared';

import {
  assignmentActionsFor,
  assignmentNoteFor,
  buildRfidAssignmentQuery,
  buildRfidCardQuery,
  cardActionsFor,
  cardNoteFor,
  holderError,
  RFID_STOCK_FILTERS,
  stockStatusLabel,
  uidError,
} from './rfid-actions';

/**
 * The RFID screen's policy, tested as the data it is: which buttons each status offers, what the
 * two query strings carry, and the one check the screen makes before sending a UID or a student
 * number. The lists mirror the backend's lifecycle rules, so a status that grew a new exit without
 * growing a button here would be a screen that hides a legal move.
 *
 * The screen is five files since the owner's ruling of 2026-11-29, which split the one page of four
 * stacked panels into four screens behind a tab bar. The wiring cases below therefore name the file
 * that carries each panel - the register, the printed list, the drawer, the ledger - and the page
 * itself is read only for what belongs to the bar and to the hand-offs between them.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const PAGE = sourceOf('../../pages/admin/RfidPage.tsx');
const INVENTORY = sourceOf('../../pages/admin/rfid/InventoryPanel.tsx');
const TO_TAG = sourceOf('../../pages/admin/rfid/ToTagPanel.tsx');
const DRAWER = sourceOf('../../pages/admin/rfid/AssignPanel.tsx');
const LEDGER = sourceOf('../../pages/admin/rfid/AssignmentsPanel.tsx');

describe('cardActionsFor', () => {
  it('offers the same four moves to every card that still has a future', () => {
    // The owner's ruling of 2026-11-24: the inventory row asks nothing about who holds the plastic
    // before it offers a way out of it. Spare stock, a pass kept for the front desk and a card a
    // student is wearing get the same four buttons, in the order the office's own list gives them.
    const buttons = ['lost', 'retire', 'disable', 'void'];
    for (const status of ['in_stock', 'visitor_pass', 'assigned'] as const) {
      expect(cardActionsFor(status).map((action) => action.kind)).toEqual(buttons);
    }
  });

  it('gives each closed status its one door back and retired none at all', () => {
    // `Recover` is the word for found plastic and `Re-instate` the word for a switch-off or a
    // write-off, both onto the shelf rather than back into a pocket. A retired card has no button,
    // which is what makes it the register's only ending - and a voided card gained its door on
    // 2026-11-24, so the row that used to sit here with nothing to press is a row with one.
    expect(cardActionsFor('lost').map((action) => action.kind)).toEqual(['recover']);
    expect(cardActionsFor('disabled').map((action) => action.kind)).toEqual(['reinstate']);
    expect(cardActionsFor('voided').map((action) => action.kind)).toEqual(['reinstate']);
    expect(cardActionsFor('retired')).toEqual([]);
  });

  it('says something on every row that is not plain stock, and nothing on stock', () => {
    // `in_stock` needs no sentence: it is the drawer the row below the button is drawn from.
    for (const status of RFID_CARD_STOCK_STATUSES) {
      const note = cardNoteFor(status);
      if (status === 'in_stock') expect(note).toBeNull();
      else expect(note).not.toBeNull();
    }
  });

  it('tells the counter that a pass does not go out to a name', () => {
    // The one rule a pass has that stock does not, said where the officer would otherwise try it.
    expect(cardNoteFor('visitor_pass')).toContain('never assigned to a student');
  });

  it('says the switched-off card still belongs to its student', () => {
    // The fact that a `Disabled` badge could be read the wrong way: it is off, not gone.
    expect(cardNoteFor('disabled')).toContain('credential is still live');
    expect(cardNoteFor('lost')).toContain('recovered');
  });

  it('names the button on the row that carries the meaning the badge does not', () => {
    // Two statuses an office could read as final: a worn card's buttons act on the credential as
    // well as the plastic, and a void is now a decision with a way back rather than an ending.
    expect(cardNoteFor('assigned')).toContain('end the live assignment as retired');
    expect(cardNoteFor('voided')).toContain('Re-instate puts it back on the shelf');
    expect(cardNoteFor('retired')).toContain('no way back');
  });

  it('handles every status the vocabulary names', () => {
    for (const status of RFID_CARD_STOCK_STATUSES) {
      expect(Array.isArray(cardActionsFor(status))).toBe(true);
    }
  });

  it('gives every move a consequence and a completion word', () => {
    // Every button on this screen opens a panel that says what the click does before it does it.
    for (const status of RFID_CARD_STOCK_STATUSES) {
      for (const action of cardActionsFor(status)) {
        expect(action.consequence.length).toBeGreaterThan(0);
        expect(action.completion.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('stockStatusLabel', () => {
  it('names the pass the way the office does, apostrophe and all', () => {
    expect(stockStatusLabel('visitor_pass')).toBe("Visitor's pass");
  });

  it('gives the two states the office named twice both of their words', () => {
    // The owner's list of 2026-11-23 says Active/Assigned and In Stock/Unassigned: the same fact
    // from the plastic and from the relationship, printed together so neither reading is a surprise.
    expect(stockStatusLabel('assigned')).toBe('Active / Assigned');
    expect(stockStatusLabel('in_stock')).toBe('In stock / Unassigned');
    expect(stockStatusLabel('disabled')).toBe('Disabled');
  });

  it('speaks for every status the vocabulary names', () => {
    // A status without a label would render as nothing on a row, and the register would appear to
    // have lost a card rather than gained a state.
    for (const status of RFID_CARD_STOCK_STATUSES) {
      expect(stockStatusLabel(status)).not.toBe(status);
    }
  });

  it('is what the stock dropdown offers, so a pass can be filtered for', () => {
    const values = RFID_STOCK_FILTERS.map((option) => option.value);
    expect(values).toEqual(['', ...RFID_CARD_STOCK_STATUSES]);
    expect(RFID_STOCK_FILTERS.find((option) => option.value === 'visitor_pass')?.label).toBe(
      "Visitor's pass",
    );
  });
});

describe('assignmentActionsFor', () => {
  it('offers the three moves only while the assignment is live', () => {
    expect(assignmentActionsFor('assigned').map((action) => action.kind)).toEqual([
      'replace',
      'retire',
      'report-lost',
    ]);
  });

  it('offers nothing for an ended assignment, and says why', () => {
    for (const status of ['replaced', 'retired', 'lost'] as const) {
      expect(assignmentActionsFor(status)).toEqual([]);
      expect(assignmentNoteFor(status)).not.toBeNull();
    }
  });

  it('handles every status the vocabulary names', () => {
    for (const status of RFID_ASSIGNMENT_STATUSES) {
      expect(Array.isArray(assignmentActionsFor(status))).toBe(true);
    }
  });
});

describe('buildRfidCardQuery', () => {
  it('carries the page and the fixed page size', () => {
    const params = new URLSearchParams(buildRfidCardQuery({ page: 3 }));
    expect(params.get('page')).toBe('3');
    expect(params.get('perPage')).toBe('20');
    expect(params.get('uid')).toBeNull();
    expect(params.get('stockStatus')).toBeNull();
    expect(params.get('holding')).toBeNull();
  });

  it('trims the UID search and carries the stock filter', () => {
    const params = new URLSearchParams(
      buildRfidCardQuery({ page: 1, uid: '  04:A8  ', stockStatus: 'in_stock' }),
    );
    expect(params.get('uid')).toBe('04:A8');
    expect(params.get('stockStatus')).toBe('in_stock');
  });

  it('asks the shelf for a stock status, not for a second axis about hands', () => {
    // The owner's ruling of 2026-11-23 narrows the drawer to in-stock plastic, which is one value of
    // the axis the dropdown already offers. The `holding=unheld` read this screen used for an hour
    // that day is gone from the query builder and from the filter type: once `disabled` carries a
    // live assignment, "not assigned" stopped meaning "nobody is wearing it", and only the status
    // itself says what may go out to a name.
    const params = new URLSearchParams(buildRfidCardQuery({ page: 1, stockStatus: 'in_stock' }));
    expect(params.get('stockStatus')).toBe('in_stock');
    expect(params.get('holding')).toBeNull();
  });

  it('omits an empty search and the no-filter status', () => {
    const params = new URLSearchParams(
      buildRfidCardQuery({ page: 1, uid: '   ', stockStatus: '' }),
    );
    expect(params.get('uid')).toBeNull();
    expect(params.get('stockStatus')).toBeNull();
  });
});

describe('buildRfidAssignmentQuery', () => {
  it('carries the page and the status filter', () => {
    const params = new URLSearchParams(buildRfidAssignmentQuery({ page: 2, status: 'assigned' }));
    expect(params.get('page')).toBe('2');
    expect(params.get('perPage')).toBe('20');
    expect(params.get('status')).toBe('assigned');
  });

  it('omits the no-filter status', () => {
    const params = new URLSearchParams(buildRfidAssignmentQuery({ page: 1, status: '' }));
    expect(params.get('status')).toBeNull();
  });

  it('carries the student search, trimmed, beside the status it narrows', () => {
    // The ledger names people, so this is the one search that asks for a number or a name rather
    // than a UID. It travels with the status filter because an office looking for Juan wants his
    // live credential, not every assignment he has ever ended.
    const params = new URLSearchParams(
      buildRfidAssignmentQuery({ page: 1, status: 'assigned', search: '  2026-00001 ' }),
    );
    expect(params.get('search')).toBe('2026-00001');
    expect(params.get('status')).toBe('assigned');
  });

  it('omits a blank search', () => {
    const params = new URLSearchParams(buildRfidAssignmentQuery({ page: 1, search: '   ' }));
    expect(params.get('search')).toBeNull();
  });
});

describe('uidError', () => {
  it('refuses an empty or whitespace-only UID', () => {
    expect(uidError('')).not.toBeNull();
    expect(uidError('   ')).not.toBeNull();
  });

  it('accepts anything with substance and leaves the shape to the server', () => {
    expect(uidError('04A8')).toBeNull();
    expect(uidError(' 04:a8 ')).toBeNull();
    expect(uidError('not-a-uid')).toBeNull();
  });
});

describe('holderError', () => {
  it('refuses an empty or whitespace-only number', () => {
    expect(holderError('')).not.toBeNull();
    expect(holderError('   ')).not.toBeNull();
  });

  it('refuses a shape the roster cannot hold, in the shared sentence', () => {
    // The same words the sign-up form gives, so a typo at the counter is not a third dialect. The
    // server answers this shape with 422 rather than a 404 for a student who does exist.
    expect(holderError('20260-0001')).toBe(STUDENT_NUMBER_MESSAGE);
    expect(holderError('2026-1')).toBe(STUDENT_NUMBER_MESSAGE);
  });

  it('accepts a well-formed number and leaves the person to the server', () => {
    // Whether the number answers to a verified student with no live credential is decided under a
    // lock, in the API's own sentence; this screen only asks that something shaped like one was typed.
    expect(holderError(' 2026-00001 ')).toBeNull();
  });
});

describe('the printed physical cards that arrive here for a tag', () => {
  it('reads them from the card queue, held to a printed card and an untagged holder', () => {
    // The register borrows the print desk's own read instead of inventing a route. Sitting under
    // `idRecordKeys.list` is the point: the print that lands a card here and the desk's own refresh
    // are the same invalidation, so the panel cannot disagree with the screen it took the card from.
    expect(TO_TAG).toContain(
      "    page: printedPage,\n    status: 'printed',\n    rfid: 'untagged',",
    );
    expect(TO_TAG).toContain('<section aria-labelledby="rfid-printed-heading"');
    expect(TO_TAG).toContain('Printed cards awaiting a tag');
  });

  it('hands the chosen card to the assign flow and drops it from this list once tagged', () => {
    // A lead, not a second workflow. The owner's ruling of 2026-11-23, in its fourth form: choosing a
    // printed card no longer seeks the holder in a student picker and no longer *is* the holder either -
    // it types the student's own number into the box below, which is what the write carries.
    expect(TO_TAG).toContain('onClick={() => onTag(item)}');
    expect(PAGE).toContain(
      "    setSeed({ printed: item, holder: item.studentNumber, uid: '' });\n    openTab('assign');",
    );
    expect(TO_TAG).not.toContain('setAssignOpen(true);');
    expect(TO_TAG).not.toContain('setPickerSearch(');

    // The owner's ruling of 2026-11-24, restoring the 2026-11-23 one that same day withdrew. The
    // withdrawal hung readiness on the card desk and left a tagged card sitting at `printed` - which
    // stopped being a cosmetic problem the moment the release shelf dropped its printed stage, because
    // then no screen listed the card or offered the move. A tag made over a printed row writes the
    // credential and then that row's own readiness, as two requests: the card desk's route stays the
    // only writer of the status, and a failed second request leaves a tag that the desk can finish.
    expect(DRAWER).toContain('const markReady = useMarkReady();');
    expect(DRAWER).toContain('markReady.mutate(');
    expect(DRAWER).toContain('{ recordId: printed.id }');
    expect(DRAWER).toContain('const printed = printedCard;');
    expect(DRAWER).toContain('is tagged and on the release shelf');
    expect(DRAWER).toContain('but marking it ready failed');

    // A credential drawn off the stock shelf for a typed name has no card standing over it, so nothing
    // is written to a card on that path, and the rest of the card's lifecycle still has no route here.
    expect(DRAWER).toContain('if (!printed) {');
    expect(DRAWER).not.toContain('usePrintRecord');
    expect(DRAWER).not.toContain('useReleaseCard');
    expect(DRAWER).not.toContain('useDeactivateCard');
  });

  it('refreshes the card queue when the register writes, because the queue reads the register', () => {
    // Nothing carries the tagged card away on a server-side status change any more, so the client's two
    // lists are joined only by this invalidation. Without it the row would sit in the list for the
    // length of the poll and look, to the office, exactly like the bug the ruling was meant to end.
    const hooks = sourceOf('./use-rfid.ts');

    expect(hooks).toContain("from '../id-records/use-id-records'");
    expect(hooks).toContain('void queryClient.invalidateQueries({ queryKey: idRecordKeys.list });');
  });

  it('names the card the drawer stands over, and forgets it once the credential is handed over', () => {
    // The printed card is a prefill, not the drawer's condition. That is the owner's ruling of
    // 2026-11-23 in its fourth form: the list used to render only inside this panel, and then only
    // rows under a named holder carried a button, so a screen with free plastic in the register
    // showed a sentence about a printed card instead of the plastic. The shelf and its buttons no
    // longer depend on `tagging` at all; what it decides is the number typed in the box and the line
    // above the list. Handing over the plastic still forgets the card, rather than a separate flag.
    expect(DRAWER).toContain('const [printedCard, setPrintedCard] = useState(seed.printed);');
    expect(DRAWER).toContain('        {printedCard ? (');
    expect(DRAWER).toContain('setPrintedCard(null);');
    expect(DRAWER).toContain('disabled={assign.isPending}');
    expect(DRAWER).not.toContain('{tagging &&');
  });

  it('changes the screen for the click, and lands on the drawer it changed', () => {
    // The owner's report of 2026-11-24: "Tag this card is not working". The handler had always run -
    // it types the holder's number and names the card - but both of those lived in the section below
    // the list, and since the ruling of 2026-11-23 that section no longer opens on a flag, so a click
    // whose only effect was off-screen read as a dead button. The owner's ruling of 2026-11-29 split
    // the page into four screens and the click became a screen change, which cannot be missed; the
    // focus stays with it, so the drawer a hand-off opens is also the thing under the keyboard.
    expect(TO_TAG).toContain('onClick={() => onTag(item)}');
    expect(PAGE).toContain('function tagPrintedCard(item: WireIdRecordQueueItem): void {');
    expect(PAGE).toContain('        <ToTagPanel onTag={tagPrintedCard} />');
    expect(DRAWER).toContain('const panel = useRef<HTMLElement>(null);');
    expect(DRAWER).toContain('panel.current?.focus();');
    expect(DRAWER).toContain('      ref={panel}');
    expect(DRAWER).toContain('      tabIndex={-1}');
    expect(DRAWER).toContain('      aria-labelledby="rfid-assign-heading"');
  });
});

describe('the stock listed in its own bounded frame, the ledger searched by student', () => {
  const hooks = sourceOf('./use-rfid.ts');

  it('lists the inventory on open, in a frame of its own that scrolls', () => {
    // The owner's ruling of 2026-11-23, reversing the one from the same day. That ruling hid the
    // register behind a UID search because a school buys plastic by the hundred; the screen then
    // opened on nothing, and the office could not manage the stock it was standing in front of. The
    // list is back and the whole thing is read on open - the gate is gone from the hook as well as
    // from the call site, so it cannot come back as a fetch the page throws away - and what holds a
    // long shelf down is a box with a height, with the pager outside the scroll rather than inside it.
    expect(hooks).toContain('export function useRfidCardInventory(filter: RfidCardFilter) {');
    expect(hooks).not.toContain('enabled');
    expect(INVENTORY).toContain(
      'useRfidCardInventory({\n    page,\n    ...(appliedUid ? { uid: appliedUid } : {}),',
    );
    expect(INVENTORY).not.toContain('uidSearched');
    expect(INVENTORY).not.toContain('The stock is searched, not scrolled.');

    // The frame and its scroll box: the section keeps its own edge, and the rows run out of room
    // before the page does.
    expect(INVENTORY).toContain(
      '<div className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface/60 p-3">',
    );
    expect(INVENTORY).toContain('<div className="max-h-[26rem] overflow-y-auto pr-1">');
    expect(INVENTORY).toContain(
      '{inventory.data ? (\n          <Pager\n            label="Card pages"',
    );
  });

  it('still searches that list by UID, and can now be narrowed by stock alone', () => {
    // The search box stays because a hundred rows of plastic still need a way to reach one. The
    // dropdown stands on its own now that the list is bounded: `Visitor's pass` on its own is the
    // front desk asking what it has to lend, which is a question the hidden list could not ask.
    expect(INVENTORY).toContain('id="rfid-search-uid"');
    expect(INVENTORY).toContain('setAppliedUid(uidInput.trim());');
    expect(INVENTORY).toContain('...(stockFilter ? { stockStatus: stockFilter as');
  });

  it('searches the assignment ledger by the student wearing the credential', () => {
    // The card register is looked up by UID because a UID names plastic; this one names people, and the
    // counter has a student in front of it. The status filter stays, because the office wants the live
    // row among the ones this student has already ended.
    expect(LEDGER).toContain('id="rfid-search-assignments"');
    expect(LEDGER).toContain('setAppliedSearch(searchInput.trim());');
    expect(LEDGER).toContain('...(appliedSearch ? { search: appliedSearch } : {}),');
    expect(LEDGER).toContain('const [appliedSearch, setAppliedSearch] = useState(');
    expect(hooks).toContain("const search = filter.search?.trim() ?? '';");
  });
});

describe("a visitor's pass is said once, at the register", () => {
  const hooks = sourceOf('./use-rfid.ts');

  it('asks at the moment the card is registered, and carries the answer', () => {
    // There is deliberately no re-label: the owner's ruling of 2026-11-23 says the state is chosen
    // when the plastic enters the register, so the only place it can be said is this checkbox. What
    // happens afterwards is the inventory row's business - the four buttons of 2026-11-24, which a
    // pass offers in exactly the same words spare stock does.
    expect(INVENTORY).toContain('checked={registerVisitorPass}');
    expect(INVENTORY).toContain('const visitorPass = registerVisitorPass;');
    expect(INVENTORY).toContain('{ uid: registerUid, visitorPass },');
    expect(INVENTORY).toContain('setRegisterVisitorPass(false);');
    expect(hooks).toContain(
      "apiPost<WireRfidCardResult>('/api/v1/rfid-cards', { uid, visitorPass })",
    );
  });

  it('names the pass on the row, from the same words the dropdown uses', () => {
    expect(INVENTORY).toContain('{stockStatusLabel(card.stockStatus)}');
    // And the chip gets its word from the same table the tones come from, so the row cannot wear a
    // raw enum while its prose says what the office says.
    expect(INVENTORY).toContain('label={rfidDisplayLabel(card.displayState)}');
  });
});

describe('the assign screen chooses plastic, not people', () => {
  const hooks = sourceOf('./use-rfid.ts');

  it('lists the in-stock cards, and only those, where the verified students used to be', () => {
    // The owner's ruling of 2026-11-23. The picker was a courtesy list of every verified account, and
    // the office had to know which plastic was free before opening the panel; now the panel says so.
    // The read is its own page state so the shelf can be turned without moving the inventory behind it.
    //
    // Narrowed again later the same day by the owner's next ruling, which REVERSES the hour the shelf
    // spent listing `holding=unheld`: the drawer is `stockStatus=in_stock`, the same axis the dropdown
    // above offers. The pass kept for the front desk and the plastic written off last term are still
    // in the register - they are the rows the officer manages there, with their own buttons - but they
    // are not what goes out to a name, so they are not on this shelf at all.
    expect(DRAWER).toContain(
      "const shelf = useRfidCardInventory({\n    page: shelfPage,\n    stockStatus: 'in_stock',\n    ...(shelfUid ? { uid: shelfUid } : {}),\n  });",
    );
    expect(DRAWER).toContain('onClick={() => submitAssign(card)}');
    expect(DRAWER).toContain('label="In-stock card pages"');
    expect(DRAWER).toContain('const [shelfPage, setShelfPage] = useState(1);');
    expect(DRAWER).toContain('noun="in-stock cards"');

    // Every row carries the button, because every row is plastic that may go out. The old refusal
    // labels are gone with the rows they described.
    expect(DRAWER).not.toContain('Not for issue');
    expect(DRAWER).not.toContain('Free stock - tag a printed card');

    // The student list is gone rather than hidden: no request for accounts leaves this screen. The UID
    // box the owner asked for on 2026-11-29 REVERSES the other half of this case's old guard, which
    // forbade a typed number on the screen at all; the case below says what the box may and may not do.
    expect(hooks).not.toContain('useEligibleStudents');
  });

  it('opens over the in-stock row the inventory found, and gives the whole shelf back', () => {
    // The owner's ruling of 2026-11-28. The office searches the register for the plastic in its hand,
    // and the row it finds offered four lifecycle buttons and no way to a name - while 1 845 in-stock
    // rows at twenty to a page is ninety-three pages to turn by hand. So the in-stock row has an
    // Assign button, and it opens the drawer over exactly that card.
    //
    // The button is a read, not a fifth lifecycle move: it carries no write of its own. The assign
    // still leaves from the drawer, by the row's id, under the same schema and the same locks. Since
    // the ruling of 2026-11-29 the row's click changes the screen rather than the scroll, so the hand
    // is across two files: the button on the register, the filter in the drawer.
    expect(PAGE).toContain('function assignFromInventory(card: WireRfidCard): void {');
    expect(PAGE).toContain("    setSeed({ printed: null, holder: '', uid: card.uidDisplay });");
    expect(PAGE).toContain(
      '<InventoryPanel setNotice={setNotice} onAssign={assignFromInventory} />',
    );
    expect(INVENTORY).toContain('onAssign={() => onAssign(card)}');
    expect(INVENTORY).toContain("const assignable = card.stockStatus === 'in_stock';");
    expect(INVENTORY).toContain('aria-label={`Assign card ${card.uidDisplay}`}');
    expect(INVENTORY).toContain('onClick={onAssign}');
    expect(INVENTORY).toContain('              {assignable ? (');

    // Which rows get it is the shelf's own rule, and no other: a worn card, a pass and the plastic
    // the register wrote off keep the four buttons they had, unchanged, with nothing added.
    expect(INVENTORY).toContain('{actions.map((action) => (');

    // The filter is named on the screen and one click from gone - a drawer that can be narrowed and
    // not widened again is a drawer the office has to reload the page to leave.
    expect(DRAWER).toContain('{shelfUid ? (');
    expect(DRAWER).toContain('<span className="font-mono font-semibold">{shelfUid}</span>');
    expect(DRAWER).toContain('Show all in-stock cards');
    expect(DRAWER).toContain(
      "onClick={() => {\n                setUidQuery('');\n                setShelfUid('');\n                setShelfPage(1);\n              }}",
    );
    expect(DRAWER).toContain('No in-stock card answers to ${shelfUid}');

    // The owner's ruling of 2026-11-29, after the browser pass found the two sentences disagreeing:
    // "one card" is a claim about what the read returned, so it lives inside that answer. A cut that
    // found nothing leaves the empty state below to say it.
    expect(DRAWER).toContain('const cardFound = shelf.data ? shelf.data.items.length > 0 : false;');
    expect(DRAWER).toContain(
      '{cardFound ? (\n              <span>\n                Filtered to one card:',
    );
    // Only the sentence is gated. A number that matches nothing is still a filter the office has to
    // be able to leave, so the way back to the whole shelf sits outside the answer.
    expect(DRAWER).toContain(
      '            ) : null}\n            <button\n              type="button"',
    );

    // A write and a Clear both let go of the filter, so the next card is not narrowed to the last one.
    expect(DRAWER).toContain("setShelfPage(1);\n          setShelfUid('');");
    expect(DRAWER).toContain("setHolderAttempted(false);\n              setShelfUid('');");
  });

  it('finds the plastic by a number typed at the counter, and writes the row that number shows', () => {
    // The owner's ruling of 2026-11-29. The office holds the card it is about to issue, and nineteen
    // hundred free rows at twenty to a page is ninety-three turns of a pager to find it - so the
    // drawer takes the number as typed, the same way the register's own search does.
    expect(DRAWER).toContain('id="rfid-assign-uid"');
    expect(DRAWER).toContain('value={uidQuery}');
    expect(DRAWER).toContain('const [uidQuery, setUidQuery] = useState(seed.uid);');

    // Pressing it cuts the shelf to that card and returns to its first page, through the one filter the
    // hand-off already drives: a number typed here and a row clicked in the register are the same read.
    expect(DRAWER).toContain(
      'event.preventDefault();\n            setShelfUid(uidQuery.trim());\n            setShelfPage(1);',
    );

    // Nothing is asked for when the box is empty, and nothing is asked twice when the box already
    // says what the shelf is cut by.
    expect(DRAWER).toContain(
      'disabled={uidQuery.trim().length === 0 || uidQuery.trim() === shelfUid}',
    );

    // The box is a read and never a write. The number the office typed is not what leaves the screen,
    // because the two paths fail differently: a mistyped digit in a search shows nothing, while a
    // mistyped digit in a write puts a credential on a stranger's plastic. The route's own `uid`
    // argument stays unused on this screen, which is what the case above about the row's id holds.
    expect(DRAWER).toContain('{ studentNumber, cardId: card.id },');
    expect(DRAWER).not.toContain('{ studentNumber, uid');

    // Every way out of the filter takes the typed number with it, so the box never shows a card the
    // shelf is no longer cut by.
    expect(DRAWER).toContain("setShelfUid('');\n          setUidQuery('');");
    expect(DRAWER).toContain("setShelfUid('');\n              setUidQuery('');");
  });

  it('takes the holder as a typed student number, checked only for shape', () => {
    // The owner's ruling of 2026-11-23: the officer has the roster card in front of them and types
    // what is printed on it. The screen asks only that a number is there and looks like one, so the
    // server's sentence about an unknown, unverified or already-carded student is what the office
    // reads when the number is real but not assignable.
    expect(DRAWER).toContain('id="rfid-holder-number"');
    expect(DRAWER).toContain('value={holderInput}');
    expect(DRAWER).toContain('if (holderError(studentNumber)) {');
    expect(DRAWER).toContain('const studentNumber = holderInput.trim();');
  });

  it('names the chosen card by the id on its row, which is how the shelf reaches the write', () => {
    // The write therefore carries `cardId`, which the server resolves under the same lock the scanner
    // path takes, beside the number the officer typed.
    expect(hooks).toContain(
      '({ studentNumber, cardId }: { readonly studentNumber: string; readonly cardId: string }) =>',
    );
    expect(hooks).toContain(
      "apiPost<WireRfidAssignmentResult>('/api/v1/rfid-assignments', { studentNumber, cardId })",
    );
    expect(DRAWER).toContain('{ studentNumber, cardId: card.id },');
  });
});

describe('the card row offers the status its own exit', () => {
  const hooks = sourceOf('./use-rfid.ts');

  it('posts each card button to its own route, named only by id', () => {
    // Six no-body writes: the row is named by id and nothing else, so the client cannot state the
    // status it wants. The server reads the locked card and answers a move that is not there.
    expect(hooks).toContain('apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/disable`)');
    expect(hooks).toContain('apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/lost`)');
    expect(hooks).toContain(
      'apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/reinstate`)',
    );
    expect(hooks).toContain(
      'apiPost<WireRfidCardResult>(`/api/v1/rfid-cards/${cardId}/mark-found`)',
    );
  });

  it('routes every card action through the one confirm flow', () => {
    // Each of the six opens the panel that says what the click does before it does it, and each is
    // the mutation whose pending flag and error the row shows. A status that grew a button without
    // growing an arm here would render a row that confirms and then writes nothing.
    expect(INVENTORY).toContain('function cardMutationFor(action: RfidCardAction) {');
    expect(INVENTORY).toContain("if (action.kind === 'retire') return retireCard;");
    expect(INVENTORY).toContain("if (action.kind === 'void') return voidCard;");
    expect(INVENTORY).toContain("if (action.kind === 'disable') return disableCard;");
    expect(INVENTORY).toContain("if (action.kind === 'lost') return markLost;");
    expect(INVENTORY).toContain("if (action.kind === 'reinstate') return reinstateCard;");
    expect(INVENTORY).toContain('return markFound;');
    expect(INVENTORY).toContain(
      'cardMutationFor(confirmation.action).mutate({ cardId: confirmation.card.id }, settled);',
    );
    expect(INVENTORY).toContain('? cardMutationFor(confirming.action)');
    expect(INVENTORY).toContain('const disableCard = useDisableRfidCard();');
    expect(INVENTORY).toContain('const markLost = useMarkRfidCardLost();');
    expect(INVENTORY).toContain('const reinstateCard = useReinstateRfidCard();');
    expect(INVENTORY).toContain('const markFound = useMarkRfidCardFound();');
  });

  it('badges a switched-off card as stopped, not as gone', () => {
    const presentation = sourceOf('../../lib/status-presentation.ts');

    expect(presentation).toContain("DISABLED: 'danger',");
  });
});

/**
 * The bar the owner's ruling of 2026-11-29 put in place of one scrolling page.
 *
 * Two things are at stake in this wiring that the model cases above cannot see. The first is the
 * address: the office bookmarks what it uses and reloads in the middle of a demo, so a tab that lived
 * only in component state would put the register back under a hand that asked for the ledger. The
 * second is the opposite - that splitting the page did not split the reads back into one screen, so
 * opening the stock list must not also fetch the ledger, the printed queue and the shelf.
 */
describe('four screens behind one bar', () => {
  function countOf(source: string, needle: string): number {
    return source.split(needle).length - 1;
  }

  it('draws one button per screen and marks the one being read', () => {
    // The bar is drawn from the same list the URL is validated against, so a fifth screen cannot exist
    // as a button no address can reach. The words and the lit colour are Account Management's, from the
    // ruling of 2026-11-23 that the office reads a roster one section at a time.
    expect(PAGE).toContain('aria-label="RFID sections"');
    expect(PAGE).toContain('RFID_TABS.map');
    expect(PAGE).toContain("aria-current={candidate.value === tab ? 'page' : undefined}");
    expect(PAGE).toContain("border-brand-700 bg-brand-700 text-white'");
    expect(PAGE).toContain("{ value: 'inventory', label: 'Card inventory' }");
    expect(PAGE).toContain("{ value: 'to-tag', label: 'Awaiting a tag' }");
    expect(PAGE).toContain("{ value: 'assign', label: 'Assign a card' }");
    expect(PAGE).toContain("{ value: 'assignments', label: 'Assignments' }");
  });

  it('reads the open screen from the address, so a reload keeps it', () => {
    // `tabFromSearch` is the whole contract: the value comes from the query, an unknown or missing one
    // opens the register, and every press writes the parameter back before the screen changes. The
    // component name is untouched, which is what keeps `/admin/rfid` - the rail entry, its tagging
    // badge, and every bookmark the owner already has - pointing at this file.
    expect(PAGE).toContain('export function RfidPage(): ReactNode {');
    expect(PAGE).toContain('const [searchParams, setSearchParams] = useSearchParams();');
    expect(PAGE).toContain('const tab = tabFromSearch(searchParams.get(TAB_PARAM));');
    expect(PAGE).toContain(
      "return TAB_VALUES.includes(raw ?? '') ? (raw as RfidTab) : 'inventory';",
    );
    expect(PAGE).toContain('params.set(TAB_PARAM, next);');
  });

  it('renders the open screen alone, with the read it belongs to', () => {
    // One conditional chain and one occurrence of each panel: four mounted sections was the old page,
    // and a bar that only hid three of them would still run four queries on every open. The hand-off
    // values ride in as the drawer's opening state, which is sound only because the chain unmounts it
    // between screens - hence the seed is passed as a prop, not written into the address.
    expect(PAGE).toContain("{tab === 'inventory' ? (");
    expect(PAGE).toContain('<AssignPanel seed={seed} setNotice={setNotice} />');
    expect(countOf(PAGE, '<InventoryPanel')).toBe(1);
    expect(countOf(PAGE, '<ToTagPanel')).toBe(1);
    expect(countOf(PAGE, '<AssignPanel')).toBe(1);
    expect(countOf(PAGE, '<AssignmentsPanel')).toBe(1);
    expect(DRAWER).toContain('useState(seed.holder)');
    expect(DRAWER).toContain('useState(seed.uid)');
  });

  it('clears the hand-off on a press and keeps it on a hand-over', () => {
    // Clicking the bar asks for a clean screen; the two handlers that carry a card or a piece of
    // plastic call `openTab` directly, because a hand-off whose seed the navigation wiped would land
    // on the drawer with nothing typed in it - the report of 2026-11-24 back in a new building.
    expect(PAGE).toContain(
      'function goTab(next: RfidTab): void {\n    setSeed(EMPTY_SEED);\n    setNotice(null);\n    openTab(next);',
    );
    expect(countOf(PAGE, "    openTab('assign');")).toBe(2);
    expect(PAGE).not.toContain("goTab('assign')");
  });

  it('holds the parts every screen reuses in one file, not in the page', () => {
    // The confirm panel, the pager and the button tone are the same three helpers on three of the four
    // screens. Carrying them in the container would mean the container renders a panel's innards, and
    // copying them into each file would mean four places to change when a write needs a new warning.
    expect(sourceOf('../../pages/admin/rfid/rfid-parts.tsx')).toContain(
      'export function ConfirmPanel(',
    );
    expect(INVENTORY).toContain(
      "import { ConfirmPanel, Pager, actionButton } from './rfid-parts';",
    );
    expect(LEDGER).toContain("import { ConfirmPanel, Pager, actionButton } from './rfid-parts';");
    expect(TO_TAG).toContain("import { Pager, actionButton } from './rfid-parts';");
    expect(DRAWER).toContain("import { Pager, actionButton } from './rfid-parts';");
  });
});

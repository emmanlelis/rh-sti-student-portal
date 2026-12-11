import { useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';

import { DeletedAccountsPanel } from './recently-deleted/DeletedAccountsPanel';
import { DeletedApplicationsPanel } from './recently-deleted/DeletedApplicationsPanel';
import { RetiredCardsPanel } from './recently-deleted/RetiredCardsPanel';

/**
 * Everything the office took out of the record, in three shelves.
 *
 * This section used to be one folder for applications, because applications were the only thing the UI
 * could take back. Account deletion has since become an act the office performs - and it writes a
 * ledger nobody could read, since the row it describes is gone - and a retired card left the register
 * for the inventory filter, which is sorted by registration date and never names who ended the card. So
 * the question the desk asks, "what did we delete and when", had one answer per kind of record and a
 * screen for only one of them.
 *
 * The three are one section with a tab bar rather than three rail items, because the rail is already
 * eleven items long and all three answers are the same question asked about different records. The path
 * is unchanged, so every bookmark and the rail keep pointing here.
 *
 * What the tabs do not share is the idea of coming back. An application restores; an account does not,
 * and says so; a retired card is simply gone. Each panel states its own case, which is why there is one
 * header and three bodies rather than a list with a button column.
 *
 * The open shelf rides in the URL (`?tab=`, one of `accounts`, `applications`, `rfid`) the way the RFID
 * register's do: the office bookmarks what it uses and reloads during a demo. Applications stay the
 * default, since that is what this path showed before the split and what a bookmark expects to find.
 */

export const DELETED_TABS = [
  { value: 'applications', label: 'Recently Deleted applications' },
  { value: 'accounts', label: 'Recently Deleted accounts' },
  { value: 'rfid', label: 'Recently Deleted RFID' },
] as const;

export type DeletedTab = (typeof DELETED_TABS)[number]['value'];

const TAB_PARAM = 'tab';

const TAB_VALUES: readonly string[] = DELETED_TABS.map((candidate) => candidate.value);

/** An unknown or missing value opens the folder the section has always held. */
function tabFromSearch(raw: string | null): DeletedTab {
  return TAB_VALUES.includes(raw ?? '') ? (raw as DeletedTab) : 'applications';
}

export function RecentlyDeletedPage(): ReactNode {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = tabFromSearch(searchParams.get(TAB_PARAM));
  const [notice, setNotice] = useState<string | null>(null);

  function goTab(next: DeletedTab): void {
    setNotice(null);

    const params = new URLSearchParams(searchParams);
    params.set(TAB_PARAM, next);
    setSearchParams(params);
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">
            Recently Deleted
          </h1>
          <p className="mt-1 text-sm text-ink-muted">
            Records the office took out of the system: requests that can go back to the queue,
            accounts that cannot, and cards that left the stock. Every entry shows who made the
            deletion.
          </p>
        </div>

        <nav aria-label="Recently Deleted sections" className="flex flex-wrap gap-2">
          {DELETED_TABS.map((candidate) => (
            <button
              key={candidate.value}
              type="button"
              aria-current={candidate.value === tab ? 'page' : undefined}
              onClick={() => goTab(candidate.value)}
              className={`rounded-md border px-3.5 py-2 text-sm font-medium transition-colors ${
                candidate.value === tab
                  ? 'border-brand-700 bg-brand-700 text-white'
                  : 'border-hairline bg-surface text-ink hover:bg-surface-muted'
              }`}
            >
              {candidate.label}
            </button>
          ))}
        </nav>

        {notice ? (
          <p
            role="status"
            className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-success"
          >
            {notice}
          </p>
        ) : null}
      </header>

      {tab === 'applications' ? (
        <DeletedApplicationsPanel setNotice={setNotice} />
      ) : tab === 'accounts' ? (
        <DeletedAccountsPanel setNotice={setNotice} />
      ) : (
        <RetiredCardsPanel setNotice={setNotice} />
      )}
    </div>
  );
}

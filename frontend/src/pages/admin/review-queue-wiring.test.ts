import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The face on a queue row.
 *
 * Which two letters stand in for a student with no picture is arithmetic in `queue-display.ts` and gets
 * tested there. What a unit test cannot see is the JSX: that the row asks for the *profile* picture
 * rather than the photograph this screen exists to judge, that the bytes come through the authorized
 * read instead of a `src` the server refuses, and that the fallback sits in the arm that runs only when
 * there really is no picture - a row that drew both would be a name inside a face.
 *
 * The document paths are pinned out of the page for the same reason the roster pins them out of
 * Account Management. The application carries its own photograph, and its route is a different one; a
 * row that read the two interchangeably would show the reviewer the very image they are being asked to
 * approve, which is the one thing this screen must not do quietly.
 */

const PAGE = readFileSync(new URL('./ReviewQueuePage.tsx', import.meta.url), 'utf8');
/** The click handlers and JSX as one line each, so the order of statements is what is asserted. */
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

describe('what the row asks for', () => {
  it('wears one avatar, built from the picture on the queue row', () => {
    const page = bodyOf('ReviewQueuePage');

    expect(countOf(page, '<RowAvatar')).toBe(1);
    expect(page).toContain('path={item.profilePhoto?.contentPath ?? null}');
    expect(page).toContain('name={item.fullName}');
  });

  it('asks for the content path and never for a storage key', () => {
    // The wire only carries `contentPath`, so this is the shape a mistake would take: a `storageKey`,
    // or a hand-built URL, which is a second copy of a route the students module owns.
    expect(PAGE).toContain('item.profilePhoto?.contentPath');
    expect(PAGE).not.toContain('storageKey');
    expect(PAGE).not.toContain('profile-photos/');
  });

  it('keeps the photograph on the paperwork out of the name line', () => {
    const page = bodyOf('ReviewQueuePage');

    // `item.review.photo` is a verdict, not an image, and is the one `photo` a row is allowed to read.
    expect(page).toContain('formatStatusLabel(item.review.photo)');
    expect(page).not.toContain('documents');
    expect(PAGE).not.toContain('api/v1');
    expect(PAGE).not.toContain('<img src="/');
  });
});

describe('what the avatar draws', () => {
  it('fetches the bytes the way every authorized picture is fetched', () => {
    const avatar = bodyOf('RowAvatar');

    expect(avatar).toContain('const { url } = useDocumentObjectUrl(path);');
    expect(avatar).toContain('<img src={url}');
    expect(avatar).toContain('alt={`Photograph of ${name}`}');
    expect(avatar).toContain('className="size-full object-cover"');
  });

  it('draws the initials only where there is no picture', () => {
    const avatar = bodyOf('RowAvatar');

    // The order is the rule: an image arm first and the letters in its alternative. Swapping the two
    // renders a face over a name for every student who has one, which no unit test would notice.
    expect(FLAT).toContain(
      '{url ? ( <img src={url} alt={`Photograph of ${name}`} className="size-full object-cover" /> ) : ( <span aria-hidden="true"',
    );
    expect(avatar).toContain('{initialsFromFullName(name)}');
    expect(countOf(avatar, 'initialsFromFullName(name)')).toBe(1);
  });

  it('keeps the fallback letters out of the accessibility name', () => {
    // A screen reader already says the name beside the circle; the letters are the shape of a photo
    // that is not there, so they are decoration and the picture keeps the only spoken label.
    const avatar = bodyOf('RowAvatar');

    expect(avatar).toContain('aria-hidden="true"');
    expect(countOf(avatar, 'aria-hidden=')).toBe(1);
  });
});

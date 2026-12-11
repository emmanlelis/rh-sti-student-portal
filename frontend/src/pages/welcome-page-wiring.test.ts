import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * What the signed-out landing page tells a stranger about this build, read off the source it is written in.
 *
 * `/` is the only screen in the system addressed to somebody with no account and no session, and it is the
 * one screen nothing else in the suite can reach: there is no browser runner here, and the root route sends
 * a signed-in session away to their own home screen before the page is drawn. So the prose is checked the
 * way the menus are - as text, in Node - rather than left to a human reading the page at a demo.
 *
 * The prose is the part worth pinning because it has already been wrong in both directions. Until 2026-12-10
 * the page described finished work as "not built yet", and the sentence that replaced it lists what the
 * office can actually rely on. A landing page that understates the build sends the school away from a
 * feature it has, exactly as one that overstates it sends them to a desk that is empty.
 *
 * What is deliberately not pinned is the layout of the prose: which line a sentence breaks on and what class
 * each element wears both move under prettier and neither is a promise to anybody. The headings are matched
 * against the whole text of their element, so a heading that quietly grows a suffix fails, and each
 * description is checked against the paragraph that follows its own heading, so two cards cannot trade
 * bodies and still pass.
 */

/** Whitespace collapsed, so a sentence is compared as words and not as line breaks. */
const PAGE = readFileSync(new URL('./WelcomePage.tsx', import.meta.url), 'utf8').replace(
  /\s+/g,
  ' ',
);

const CARD1_HEADING = 'Available in this build';
const CARD1_BODY =
  'Student and administrator sign-in, ID applications with photograph and signature uploads, application review, card printing, RFID management, visitor registration and campus gate monitoring.';

const CARD2_HEADING = 'Needs setup';

const CARD3_HEADING = 'Verification still in progress';
const CARD3_BODY =
  'Some workflows still require end-to-end verification, including physical card printing, campus reader reliability and production deployment. This build is currently running in a development environment.';

/**
 * The whole text of every `tag` element, in document order, with nested markup removed.
 *
 * Non-greedy up to the matching close tag is enough here because no element of these tags holds another of
 * the same tag; the page's one nested case is a `<code>` inside a paragraph, which this reads as text.
 */
function textsOf(tag: string): string[] {
  const every = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gu');

  return [...PAGE.matchAll(every)].map((match) =>
    (match[1] ?? '')
      .replace(/<[^>]*>/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

/** A card is its heading paragraph with the body paragraph immediately after it. */
function card(heading: string): { body: string | undefined; found: boolean } {
  const at = textsOf('p').indexOf(heading);

  return { found: at !== -1, body: textsOf('p')[at + 1] };
}

describe('the landing page describes the build as it is', () => {
  it('calls the first card what it is', () => {
    expect(textsOf('p'), 'no paragraph reads exactly the approved heading').toContain(
      CARD1_HEADING,
    );
  });

  it('lists the finished work under the first card, and nothing else', () => {
    expect(card(CARD1_HEADING)).toEqual({ found: true, body: CARD1_BODY });
  });

  it('leaves the setup card standing under the same heading', () => {
    // Its body is the one paragraph on the page that carries markup inside it, so the heading is the
    // half that can be compared as plain text - and the half that has never been wrong.
    expect(textsOf('p')).toContain(CARD2_HEADING);
  });

  it('calls the third card what it is', () => {
    expect(textsOf('p'), 'no paragraph reads exactly the approved heading').toContain(
      CARD3_HEADING,
    );
  });

  it('names the work still unproven under the third card, and nothing else', () => {
    expect(card(CARD3_HEADING)).toEqual({ found: true, body: CARD3_BODY });
  });

  it('apologises for nothing', () => {
    // Every built screen the menu reaches is checked by `menu-wiring.test.ts`; this is the one screen
    // outside the menu, and the sentence this rule was written for lived here until 2026-12-10.
    expect(PAGE.toLowerCase()).not.toContain('not built yet');
  });
});

describe('the landing page still leads somewhere', () => {
  const links = new Map(
    [...PAGE.matchAll(/<Link\b[^>]*?to="([^"]+)"[^>]*>([\s\S]*?)<\/Link>/gu)].map((match) => [
      match[1] ?? '',
      (match[2] ?? '').replace(/\s+/g, ' ').trim(),
    ]),
  );

  it('offers sign in', () => {
    expect(links.get('/login')).toBe('Sign in');
  });

  it('offers a student account', () => {
    expect(links.get('/register')).toBe('Create a student account');
  });

  it('draws the workflow from the shared contract, not from prose', () => {
    expect(textsOf('h2')).toContain('Application workflow');
    expect(PAGE).toContain("import { APPLICATION_PROGRESS_STEPS } from '@rh-sti/shared'");
    expect(PAGE).toContain('APPLICATION_PROGRESS_STEPS.map');
  });
});

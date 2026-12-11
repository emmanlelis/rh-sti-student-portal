import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The glyphs the two menus wear, and the one box they are all drawn in.
 *
 * These are source-contract cases for the same reason the rest of the menu is tested that way: there is no
 * browser runner here, and the properties worth holding are properties of the drawing - that a section cannot
 * lose its glyph silently, that nothing in the sheet draws outside the shared 16px box, and that the column
 * still lets a label wrap now that a glyph spends 24 of its pixels.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const SHELL = sourceOf('./AppShell.tsx');
const ICONS = sourceOf('./nav-icons.tsx');

/** One menu's entries, as the shell writes them. */
function navListOf(key: string): string {
  const start = SHELL.indexOf(`${key}: [`);
  if (start < 0) throw new Error(`No "${key}" menu in the shell.`);

  return SHELL.slice(start, SHELL.indexOf('],', start));
}

function pathsOf(block: string): string[] {
  return [...block.matchAll(/to: '([^']+)'/g)].map((found) => found[1] as string);
}

/** The map the sheet publishes, cut out so its keys are read as keys and not as prose. */
function glyphMap(): string {
  const start = ICONS.indexOf('export const NAV_ICONS');

  return ICONS.slice(start, ICONS.indexOf('};', start) + 2);
}

function drawnPaths(): string[] {
  return [...glyphMap().matchAll(/^\s*'([^']+)':\s*Nav\w+,/gmu)].map((found) => found[1] as string);
}

const ADMIN = pathsOf(navListOf('admin'));
const STUDENT = pathsOf(navListOf('student'));

describe('the sections and their glyphs', () => {
  it('draws a glyph for every section of the administrator menu', () => {
    expect(ADMIN).toHaveLength(11);

    for (const path of ADMIN) {
      expect(drawnPaths(), `${path} has no glyph`).toContain(path);
    }
  });

  it('draws one for every section of the student row', () => {
    expect(STUDENT).toHaveLength(4);

    for (const path of STUDENT) {
      expect(drawnPaths(), `${path} has no glyph`).toContain(path);
    }
  });

  it('keeps the pair honest, so a renamed section cannot leave a glyph behind', () => {
    // Read the other way round, this is the case that notices a menu change: the sheet answers for exactly
    // the paths the shell offers, which is why the two assertions below compare sets rather than counts.
    expect(new Set(drawnPaths())).toEqual(new Set([...ADMIN, ...STUDENT]));
  });

  it('wears nothing at the door', () => {
    // Ruled on 2026-12-01: the glyphs are for the two menus a person signs in to. Sign in and sign up are a
    // way in, and a picture beside each would only decorate the pair nobody navigates by.
    const signedOut = SHELL.slice(
      SHELL.indexOf('SIGNED_OUT_NAV'),
      SHELL.indexOf('];', SHELL.indexOf('SIGNED_OUT_NAV')),
    );

    expect(signedOut).toContain("to: '/login'");
    for (const path of pathsOf(signedOut)) {
      expect(drawnPaths(), `${path} should not carry a glyph`).not.toContain(path);
    }
  });
});

describe('where the glyph is drawn', () => {
  const navLinks = SHELL.slice(
    SHELL.indexOf('function NavLinks'),
    SHELL.indexOf('function WaitingCount'),
  );

  it('takes the glyph by the path the link goes to, not by a field on the entry', () => {
    // The nav entries are quoted verbatim by ten other test files, one down to its closing brace, and the
    // glyph belongs with the drawings - so a section's own line stays exactly as those files read it.
    expect(navLinks).toContain('NAV_ICONS[item.to]');
    expect(
      SHELL.slice(SHELL.indexOf('type NavItem'), SHELL.indexOf('const NAV_BY_ROLE')),
    ).not.toContain('icon');
  });

  it('draws the glyph ahead of the words it stands for', () => {
    expect(navLinks.indexOf('{Glyph ? <Glyph /> : null}')).toBeGreaterThan(-1);
    expect(navLinks.indexOf('{Glyph ? <Glyph /> : null}')).toBeLessThan(
      navLinks.indexOf('<span>{item.label}</span>'),
    );
  });

  it('asks for the glyph once, so both menus get it', () => {
    // The column and the header row are two renderings of one list; a glyph granted to only one of them
    // would mean the office's menu and the student's menu disagree about what a section looks like.
    expect(navLinks.split('<Glyph').length - 1).toBe(1);
    expect(SHELL.split('variant=').length - 1).toBe(2);
  });

  it('lets the label wrap, because a glyph spends 24 of the column’s 208 pixels', () => {
    // md:w-52 is 208px, the link keeps 12px either side of its own padding, and a 16px glyph plus the
    // existing gap-2 spends 24 of what is left: 160px for the words, where 184 used to be. 'Account
    // management' fits; 'Recently Deleted' fits; the rule that must survive is the one that wraps rather
    // than the one that measures.
    expect(SHELL).toContain('md:w-52');
    expect(SHELL).toContain('md:whitespace-normal');
    expect(SHELL).toContain('gap-2');
    expect(ICONS).toContain('width: 16');
  });

  it('holds the words against the left edge, and pushes only the count to the right', () => {
    // The column's links used to carry `md:justify-between`, which was harmless while a link's only child
    // was its label and wrong the moment a glyph became the second one: space-between throws the last child
    // to the end of the line, so the section's name sat at the far side of the column, away from its own
    // picture. `ml-auto` on the count is the only rule here that right-aligns anything, which is what the
    // counters were always meant to do.
    const rail = SHELL.slice(SHELL.indexOf('rail: {'), SHELL.indexOf('} as const'));
    expect(rail).not.toContain('justify-between');
    expect(rail).toContain('text-left');

    const counters = SHELL.slice(
      SHELL.indexOf('function WaitingCount'),
      SHELL.indexOf('const LINK_STYLES'),
    );
    expect(counters).toContain('ml-auto');
  });
});

describe('the box every glyph is drawn in', () => {
  it('holds the whole sheet to one stroke and one box', () => {
    expect(ICONS).toContain("viewBox: '0 0 16 16'");
    expect(ICONS).toContain('strokeWidth: 1.5');
    expect(ICONS).toContain("stroke: 'currentColor'");
    expect(ICONS).toContain("'aria-hidden': true");

    // One `<svg>` in the file means one place the weight is set. A glyph that carried its own stroke would
    // pass every visual check until it sat next to its neighbours in the column.
    expect(ICONS.split('<svg').length - 1).toBe(1);
    expect(ICONS.split('strokeWidth').length - 1).toBe(1);
  });

  it('draws fifteen glyphs, each through that box', () => {
    expect([...ICONS.matchAll(/^export function Nav\w+\(/gm)]).toHaveLength(15);
    expect(ICONS.split('<Glyph>').length - 1).toBe(15);
  });

  it('lets the link colour do the state, so active and idle need no rule', () => {
    // No glyph names a colour of its own; `currentColor` is what makes the white-on-brand active row and the
    // muted idle row take their pictures with them.
    expect(ICONS).not.toMatch(/(?:stroke|fill):\s*'(?!currentColor|none)/u);
  });
});

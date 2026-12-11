import { describe, expect, it } from 'vitest';

import { safeNextPath } from './next-path';

/**
 * The one place that decides whether a `?next=` may be obeyed.
 *
 * Both credential screens ask, and an open redirect only has to be forgotten on one of them to
 * be true of the site. A rejected value is `null`, which means "go to the screen your role works
 * from" - not "stay put", because the screen that has to answer this one is on its way out.
 */

describe('where a signed-in visitor may be sent', () => {
  it('honours a path on this site', () => {
    expect(safeNextPath('/application')).toBe('/application');
    expect(safeNextPath('/admin/review/12')).toBe('/admin/review/12');
    expect(safeNextPath('/me?tab=documents')).toBe('/me?tab=documents');
  });

  it('refuses every address that belongs to somebody else', () => {
    expect(safeNextPath('//evil.example/phish')).toBeNull();
    expect(safeNextPath('https://evil.example/phish')).toBeNull();
    expect(safeNextPath('http://evil.example/phish')).toBeNull();
    // A backslash is a slash to the URL parser, so `/\host` is protocol-relative too.
    expect(safeNextPath('/\\evil.example/phish')).toBeNull();
    expect(safeNextPath('\\evil.example/phish')).toBeNull();
  });

  it('refuses a relative path, which would mean a different page per caller', () => {
    expect(safeNextPath('application')).toBeNull();
    expect(safeNextPath('')).toBeNull();
    expect(safeNextPath(null)).toBeNull();
  });
});

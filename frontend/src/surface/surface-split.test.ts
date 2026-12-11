import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * The two surfaces, and what each one is allowed to know about.
 *
 * The split is a build-time fact - `vite build --mode student` resolves `@app-surface` to a different
 * module - so there is no runtime branch to exercise and no browser runner here to click through it. What
 * can be checked in Node is the thing that makes the split true: the student's root module must not read
 * an administrator's screen into its import graph, because an import the bundler never sees is a route no
 * address can reach. The office's root must still read the whole application, or the laptop loses sections
 * nobody asked it to lose.
 *
 * A literal search of the source is the honest form of that question here. The alternative - importing
 * both modules and inspecting a route table - would need a DOM, and the moment such a test asserted on a
 * rendered screen it would be testing React Router rather than this build.
 *
 * What sits beside this file rather than inside it: the decisive evidence is the built `dist`, where the
 * student bundle is shown to hold none of the administrator's text and the office bundle holds all of it.
 */

function sourceOf(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const STUDENT = sourceOf('./root-student.tsx');
const FULL = sourceOf('./root-full.ts');
const APP = sourceOf('../App.tsx');
const MAIN = sourceOf('../main.tsx');
const VITE = sourceOf('../../vite.config.ts');

/** Every module path the file imports, in the order it writes them. */
function importsOf(source: string): string[] {
  return [...source.matchAll(/from\s+'([^']+)'/gu)]
    .map((match) => match[1])
    .filter((specifier): specifier is string => specifier !== undefined);
}

describe('the student surface', () => {
  it('imports no administrator, gate or kiosk screen', () => {
    // `App.tsx` is the office's route tree, and every administrator and wall screen is reachable only
    // through it. `AppShell` is shared and legitimately appears here: it is the chrome, not a route.
    const forbidden = importsOf(STUDENT).filter(
      (spec) =>
        spec.endsWith('/App') ||
        spec.includes('/admin/') ||
        spec.includes('/gate/') ||
        spec.includes('gate-display') ||
        spec.includes('kiosk-model'),
    );

    expect(forbidden).toEqual([]);
  });

  it('registers no administrator address and no wall-kiosk address', () => {
    expect(STUDENT).not.toMatch(/path="\/admin/u);
    expect(STUDENT).not.toMatch(/path="\/gate-display/u);
    expect(STUDENT).not.toContain('ProtectedRoute role="admin"');
    expect(STUDENT).not.toContain('gateFromPathname');
    expect(STUDENT).not.toContain('isVisitorKioskPath');
  });

  it('answers an unknown address rather than a blank screen', () => {
    expect(STUDENT).toContain('<Route path="*" element={<NotFoundPage />} />');
  });

  it('keeps the four student sections and the two public doors', () => {
    for (const path of [
      '/id-application',
      '/profile',
      '/requests',
      '/campus-log',
      '/login',
      '/register',
    ]) {
      expect(STUDENT).toContain(`path="${path}"`);
    }
  });

  it('guards every student route the same way the office tree does', () => {
    const guarded = countOf(STUDENT, '<ProtectedRoute role="student">');

    expect(guarded).toBe(4);
  });

  it('turns an administrator away without the office chrome, and hands back the sign-out', () => {
    expect(STUDENT).toContain(
      "if (status === 'signedIn' && user?.role === 'admin') return <OfficeOnlyScreen />;",
    );

    const shellAt = STUDENT.indexOf('<AppShell>');
    const noticeAt = STUDENT.indexOf('function OfficeOnlyScreen');

    // The branch has to be taken before the shell is rendered, or the eleven-section menu is drawn
    // around the message that says the menu belongs on the laptop.
    expect(STUDENT.indexOf('return <OfficeOnlyScreen />')).toBeLessThan(shellAt);
    expect(noticeAt).toBeGreaterThan(0);
    expect(STUDENT.slice(noticeAt)).toContain('signOut');
  });
});

describe('the office surface', () => {
  it('is the untouched application rather than a copy of it', () => {
    expect(FULL).toContain("export { App } from '../App';");
    expect(countOf(FULL, 'export ')).toBe(1);
    expect(importsOf(FULL)).toEqual(['../App']);
  });

  it('still reaches every administrator section through App.tsx', () => {
    for (const path of [
      '/admin',
      '/admin/accounts',
      '/admin/review',
      '/admin/print-id',
      '/admin/rfid',
      '/admin/for-release',
      '/admin/released',
      '/admin/admins',
      '/admin/campus-monitor',
      '/admin/visitors',
      '/admin/recently-deleted',
      '/admin/manual-application',
    ]) {
      expect(APP).toContain(`path="${path}"`);
    }

    expect(APP).toContain('ProtectedRoute role="admin"');
  });
});

describe('the entry point and the bundler', () => {
  it('asks the bundler which application to render, and never both', () => {
    expect(MAIN).toContain("import { App } from '@app-surface';");
    expect(MAIN).not.toContain("from './App'");
  });

  it('chooses the module from the build mode, with the office as the default', () => {
    expect(VITE).toContain("mode === 'student' ? './src/surface/root-student.tsx'");
    expect(VITE).toContain("'./src/surface/root-full.ts'");
    expect(VITE).toContain("'@app-surface'");
    expect(VITE).toMatch(/export default defineConfig\(\(\{ mode \}\)/u);
  });
});

/** How many times a source says a string - four guards is a different claim from `contains`. */
function countOf(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Express } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { cacheControlFor, isApiPath } from '../src/http/portal.js';

/**
 * The portal's files, served by the API process - and the two things that must survive that.
 *
 * A hosted pilot is one origin, so a student's deep link (`/profile`, which is a route inside the bundle and
 * not a file anywhere) has to be answered with the application shell, and an un-updated shell must never be
 * cached. Both of those are done by handing every unmatched GET the document, which is also the shape of a
 * bug: the same rule aimed carelessly turns a mistyped API path into an HTML page with a 200, and a client
 * that reads `error.code` from a JSON body instead finds markup. So the fallback is tested from both sides -
 * a student address gets the app, and everything the API owns still answers as the API.
 *
 * The fixture is a built bundle in miniature: an `index.html` and a hashed file under `assets/`, because
 * those two are the only names the caching rules distinguish.
 */

const SHELL = '<!doctype html><title>RH-STI student portal</title><div id="root"></div>';
const ASSET = 'console.log("built");';

let dist: string;
let app: Express;

beforeAll(() => {
  dist = mkdtempSync(join(tmpdir(), 'rh-sti-portal-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), SHELL);
  writeFileSync(join(dist, 'assets', 'index-4f2a1c.js'), ASSET);

  app = createApp(null, { portalDistDir: dist });
});

afterAll(() => {
  rmSync(dist, { recursive: true, force: true });
});

describe('a student address', () => {
  it('gets the application shell, and is told not to keep it', async () => {
    const response = await request(app).get('/');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/html/u);
    expect(response.text).toContain('RH-STI student portal');
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('answers a deep link that is a route rather than a file', async () => {
    for (const path of ['/profile', '/requests', '/campus-log', '/id-application']) {
      const response = await request(app).get(path);

      expect(response.status).toBe(200);
      expect(response.text).toContain('id="root"');
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  /**
   * The server has no opinion about which addresses exist, and that is the arrangement the student build
   * depends on: `/admin` is served the same shell, and the bundle - which holds no admin route - is what
   * answers it with the not-found screen.
   */
  it('serves the shell for an address this surface does not have', async () => {
    const response = await request(app).get('/admin/review');

    expect(response.status).toBe(200);
    expect(response.text).toContain('id="root"');
  });
});

describe('a cached file', () => {
  it('is immutable under assets/', async () => {
    const response = await request(app).get('/assets/index-4f2a1c.js');

    expect(response.status).toBe(200);
    expect(response.text).toBe(ASSET);
    expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('stays a missing file rather than becoming the app', async () => {
    const response = await request(app).get('/assets/index-deadbe.js');

    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toMatch(/application\/json/u);
  });

  it('names each kind of file its own rule', () => {
    expect(cacheControlFor('/dist', '/dist/index.html')).toBe('no-store');
    expect(cacheControlFor('/dist', '/dist/assets/app-9z8y.js')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(cacheControlFor('/dist', '/dist/favicon.svg')).toBe(
      'public, max-age=0, must-revalidate',
    );
  });
});

describe('the API and the probes', () => {
  it('still answers an endpoint that exists', async () => {
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/u);
  });

  it('still answers a data route with its own 503 rather than with the shell', async () => {
    const response = await request(app).get('/api/v1/auth/me');

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('keeps answering the JSON 404 for an endpoint nobody wrote', async () => {
    const response = await request(app).get('/api/v1/definitely-not-a-route');

    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toMatch(/application\/json/u);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });

  it('does not serve the shell to a method that is not a page load', async () => {
    const response = await request(app).post('/profile');

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });

  it('cannot be walked out of the directory it was given', async () => {
    const response = await request(app).get('/%2e%2e/%2e%2e/package.json');

    expect(response.status).toBe(404);
  });

  it('knows the paths it must leave alone', () => {
    expect(isApiPath('/api/v1/auth/login')).toBe(true);
    expect(isApiPath('/api')).toBe(true);
    expect(isApiPath('/health/ready')).toBe(true);
    expect(isApiPath('/profile')).toBe(false);
    expect(isApiPath('/apiv2')).toBe(false);
    expect(isApiPath('/apiology')).toBe(false);
  });
});

describe('the laptop, which did not ask for any of this', () => {
  it('still answers a page address with the API 404 when serving is off', async () => {
    const response = await request(createApp(null)).get('/profile');

    expect(response.status).toBe(404);
    expect(response.headers['content-type']).toMatch(/application\/json/u);
  });
});

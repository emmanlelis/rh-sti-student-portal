import { describe, expect, it } from 'vitest';

import { resolveStorageSettings } from '../src/config/storage-settings.js';

/**
 * Where the bytes go, decided from the environment before anything is listening.
 *
 * The rule these tests hold is that a half-configured bucket is a start-up failure and not a
 * first-upload failure: `STORAGE_PROVIDER=s3` with no bucket, a bucket name the service would
 * reject, or an http endpoint are all deployment mistakes whose cost is a student's photo
 * attempt. The messages are asserted by the key they name, and one of them is asserted not to
 * contain a credential, because these strings are written to the boot log.
 */

const COMPLETE = {
  STORAGE_PROVIDER: 's3',
  S3_BUCKET: 'rh-sti-documents',
  S3_REGION: 'us-east-1',
  S3_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
  S3_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY',
} as const;

function settings(
  overrides: Partial<Record<keyof typeof COMPLETE | 'S3_ENDPOINT_URL', string>> = {},
) {
  return resolveStorageSettings({ ...COMPLETE, ...overrides });
}

describe('provider selection', () => {
  it('keeps the local directory unless told otherwise', () => {
    const resolved = resolveStorageSettings({ STORAGE_PROVIDER: 'local-disk' });

    expect(resolved).toEqual({ kind: 'local-disk', s3: null });
  });

  it('ignores the bucket keys entirely on the disk provider', () => {
    // A leftover S3_* line in a developer's file must not be able to fail the boot of a
    // process that is not going to read it.
    const resolved = resolveStorageSettings({
      STORAGE_PROVIDER: 'local-disk',
      S3_BUCKET: 'Not A Valid Bucket',
      S3_ENDPOINT_URL: 'http://elsewhere.invalid',
    });

    expect(resolved.kind).toBe('local-disk');
  });

  it('accepts the provider name in any case, with stray spaces', () => {
    expect(settings({ STORAGE_PROVIDER: '  S3 ' }).kind).toBe('s3');
  });

  it('refuses a provider name this process cannot serve', () => {
    expect(() => resolveStorageSettings({ STORAGE_PROVIDER: 'supabase' })).toThrow(
      /STORAGE_PROVIDER must be one of: local-disk, s3/,
    );
  });
});

describe('missing configuration', () => {
  it('names every key the bucket provider still needs', () => {
    const error = captureError(() =>
      resolveStorageSettings({ STORAGE_PROVIDER: 's3', S3_BUCKET: 'rh-sti-documents' }),
    );

    expect(error).toContain('S3_REGION is not set');
    expect(error).toContain('S3_ACCESS_KEY_ID is not set');
    expect(error).toContain('S3_SECRET_ACCESS_KEY is not set');
    // One problem per line, so an operator fixes the file in one edit instead of one boot.
    expect(error.split('is not set').length - 1).toBe(3);
  });

  it('treats a blank value as absent', () => {
    const error = captureError(() => settings({ S3_REGION: '   ' }));

    expect(error).toContain('S3_REGION is not set');
  });

  it('does not repeat the secret it is complaining about', () => {
    const error = captureError(() =>
      settings({ S3_ENDPOINT_URL: 'http://rh-sti-documents.nowhere.invalid' }),
    );

    expect(error).toContain('S3_ENDPOINT_URL');
    expect(error).not.toContain(COMPLETE.S3_SECRET_ACCESS_KEY);
    expect(error).not.toContain(COMPLETE.S3_ACCESS_KEY_ID);
  });
});

describe('bucket name', () => {
  it('accepts the names Supabase and AWS allow', () => {
    for (const bucket of ['rh-sti-documents', 'rh-sti.documents', 'a'.repeat(63)]) {
      expect(settings({ S3_BUCKET: bucket }).kind).toBe('s3');
    }
  });

  it('refuses the names that fail later in a request', () => {
    for (const bucket of [
      'RH-STI-Documents',
      'rh_sti_documents',
      'r',
      'a'.repeat(64),
      '-leading-hyphen',
      'trailing-hyphen-',
      'double..dot',
    ]) {
      expect(() => settings({ S3_BUCKET: bucket }), bucket).toThrow(/S3_BUCKET/);
    }
  });
});

describe('endpoint', () => {
  it('is optional, and null means AWS', () => {
    const resolved = settings();

    expect(resolved.kind === 's3' && resolved.s3.endpoint).toBeNull();
  });

  it('keeps the path of a Supabase endpoint', () => {
    const endpoint = 'https://abcdefghijklmnop.supabase.co/storage/v1/s3';
    const resolved = settings({ S3_ENDPOINT_URL: endpoint });

    expect(resolved.kind === 's3' && resolved.s3.endpoint).toBe(endpoint);
  });

  it('refuses to send credentials over plain http', () => {
    expect(() => settings({ S3_ENDPOINT_URL: 'http://minio.lan:9000' })).toThrow(/https:/);
  });

  it('refuses a query string and a fragment, which the client would drop', () => {
    expect(() =>
      settings({ S3_ENDPOINT_URL: 'https://x.supabase.co/storage/v1/s3?version=2' }),
    ).toThrow(/no query string or fragment/);
    expect(() =>
      settings({ S3_ENDPOINT_URL: 'https://x.supabase.co/storage/v1/s3#uploads' }),
    ).toThrow(/no query string or fragment/);
  });

  it('refuses something that is not a URL at all', () => {
    expect(() => settings({ S3_ENDPOINT_URL: 'supabase.co' })).toThrow(
      /S3_ENDPOINT_URL is not a URL/,
    );
  });
});

function captureError(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the configuration to be refused');
}

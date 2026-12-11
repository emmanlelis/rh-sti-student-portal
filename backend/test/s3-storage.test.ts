import { describe, expect, it } from 'vitest';

import { documentStorageKey } from '../src/services/storage/index.js';
import {
  InvalidStorageKeyError,
  StorageObjectConflictError,
  StorageObjectMissingError,
} from '../src/services/storage/provider.js';
import { createS3Storage, s3ClientOptions, type S3Api } from '../src/services/storage/s3.js';

/**
 * The S3 provider against a recording fake - no network, no bucket, no credentials that
 * exist anywhere.
 *
 * What is worth proving here is not that the AWS SDK works, but the decisions this provider
 * makes on top of it: which request a call turns into, how an error code becomes one of the
 * three shared typed errors, that a listing is paged and normalised into the same shape the
 * disk provider returns, and that nothing in a request says "public". The fake exists so
 * those decisions are the only thing under test.
 */

const BUCKET = 'rh-sti-documents';

/** Values invented for this file. They name no account and are never written to a log. */
const FAKE_ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
const FAKE_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY';

const CONFIG = {
  bucket: BUCKET,
  region: 'us-east-1',
  endpoint: null,
  accessKeyId: FAKE_ACCESS_KEY_ID,
  secretAccessKey: FAKE_SECRET_ACCESS_KEY,
} as const;

/** A page of a listing, in the shape the service answers with. */
type FakePage = {
  Contents?: { Key?: string; Size?: number; LastModified?: Date | string }[];
  IsTruncated?: boolean;
  NextContinuationToken?: string;
};

type FakeHandlers = {
  headBucket?: () => Promise<unknown>;
  headObject?: () => Promise<unknown>;
  putObject?: () => Promise<unknown>;
  getObject?: () => Promise<{ Body?: unknown }>;
  deleteObject?: () => Promise<unknown>;
  listObjectsV2?: (token?: string) => Promise<FakePage>;
};

type RecordedCall = { readonly op: string; readonly input: Record<string, unknown> };

function fakeStorage(handlers: FakeHandlers = {}): {
  storage: ReturnType<typeof createS3Storage>;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];

  function track(op: string, input: unknown): void {
    calls.push({ op, input: input as Record<string, unknown> });
  }

  const api: S3Api = {
    headBucket: async (input) => {
      track('headBucket', input);
      return handlers.headBucket ? handlers.headBucket() : {};
    },
    headObject: async (input) => {
      track('headObject', input);
      return handlers.headObject ? handlers.headObject() : {};
    },
    putObject: async (input) => {
      track('putObject', input);
      return handlers.putObject ? handlers.putObject() : {};
    },
    getObject: async (input) => {
      track('getObject', input);
      return handlers.getObject ? handlers.getObject() : {};
    },
    deleteObject: async (input) => {
      track('deleteObject', input);
      return handlers.deleteObject ? handlers.deleteObject() : {};
    },
    listObjectsV2: async (input) => {
      track('listObjectsV2', input);
      return handlers.listObjectsV2
        ? handlers.listObjectsV2(input.ContinuationToken)
        : { Contents: [] };
    },
  };

  return { storage: createS3Storage({ ...CONFIG, api }), calls };
}

/** The 404 the SDK raises, as the wire actually raises it. */
function notFound(name = 'NotFound'): Error {
  return Object.assign(new Error('NotFound'), { name, $metadata: { httpStatusCode: 404 } });
}

function forbidden(): Error {
  return Object.assign(new Error('Access Denied'), {
    name: 'AccessDenied',
    $metadata: { httpStatusCode: 403 },
  });
}

function streamOf(bytes: Uint8Array): { transformToByteArray(): Promise<Uint8Array> } {
  return { transformToByteArray: async () => bytes };
}

describe('upload', () => {
  it('sends the key, the bucket and the bytes - and nothing else', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    const body = Buffer.from('a photo of a student');
    // The head answers 404: the key is free, so the put goes through.
    const { storage, calls } = fakeStorage({
      headObject: async () => {
        throw notFound();
      },
    });

    await expect(storage.put(key, body)).resolves.toBeUndefined();

    const put = calls.find((call) => call.op === 'putObject');
    expect(put?.input).toEqual({ Bucket: BUCKET, Key: key, Body: body });
  });

  it('refuses to overwrite a key that is already there', async () => {
    const key = documentStorageKey('9a12b3c4-d5e6-47f8-9a0b-c1d2e3f4a5b6', 'png');
    const { storage, calls } = fakeStorage({
      headObject: async () => {
        throw notFound('NoSuchKey');
      },
    });

    // First upload sees an empty bucket and goes through.
    await storage.put(key, Buffer.from('first'));
    expect(calls.filter((call) => call.op === 'putObject')).toHaveLength(1);

    const second = fakeStorage();
    await expect(second.storage.put(key, Buffer.from('second'))).rejects.toThrow(
      StorageObjectConflictError,
    );
    expect(second.calls.map((call) => call.op)).toEqual(['headObject']);
  });

  it('checks the key before it reaches the network', async () => {
    const { storage, calls } = fakeStorage();

    await expect(storage.put('documents/../../etc/passwd', Buffer.from('x'))).rejects.toThrow(
      InvalidStorageKeyError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe('retrieval', () => {
  it('returns the stored bytes', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    const { storage } = fakeStorage({
      getObject: async () => ({ Body: streamOf(Buffer.from('the photo')) }),
    });

    expect(await storage.get(key)).toEqual(Buffer.from('the photo'));
  });

  it('maps a missing object to the shared typed error, whichever spelling carried it', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');

    for (const failure of [
      notFound('NoSuchKey'),
      notFound(),
      { $metadata: { httpStatusCode: 404 } },
    ]) {
      const { storage } = fakeStorage({
        getObject: async () => {
          throw failure;
        },
      });

      await expect(storage.get(key)).rejects.toThrow(StorageObjectMissingError);
    }
  });

  it('passes a server-side failure through untouched', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    const { storage } = fakeStorage({
      getObject: async () => {
        throw Object.assign(new Error('Please retry'), {
          name: 'InternalError',
          $metadata: { httpStatusCode: 500 },
        });
      },
    });

    // A 500 is not a missing photo: the route must not answer 404 for a bucket that is down.
    await expect(storage.get(key)).rejects.toThrow(/Please retry/);
  });

  it('answers a zero-byte object as empty bytes rather than as missing', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'pdf');
    const { storage } = fakeStorage({ getObject: async () => ({}) });

    expect(await storage.get(key)).toEqual(Buffer.alloc(0));
  });

  it('reports existence without asking for the body', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    const present = fakeStorage();
    const absent = fakeStorage({
      headObject: async () => {
        throw notFound();
      },
    });
    const refused = fakeStorage({
      headObject: async () => {
        throw forbidden();
      },
    });

    await expect(present.storage.exists(key)).resolves.toBe(true);
    await expect(absent.storage.exists(key)).resolves.toBe(false);
    // Refused is not "absent": a credentials problem must not read as a deleted file.
    await expect(refused.storage.exists(key)).rejects.toThrow(/Access Denied/);

    expect(present.calls.map((call) => call.op)).toEqual(['headObject']);
  });
});

describe('deletion', () => {
  it('deletes by key and asks no questions', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    const { storage, calls } = fakeStorage();

    await expect(storage.delete(key)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toEqual({ Bucket: BUCKET, Key: key });
  });

  it('is idempotent without a pre-check, because DeleteObject is', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    const { storage, calls } = fakeStorage();

    await storage.delete(key);
    await storage.delete(key);

    // The disk provider deletes a missing file happily; so does a bucket. Two calls, both fine.
    expect(calls.map((call) => call.op)).toEqual(['deleteObject', 'deleteObject']);
  });

  it('refuses a traversal key before it can delete anything', async () => {
    const { storage, calls } = fakeStorage();

    await expect(storage.delete('documents/../secrets.jpg')).rejects.toThrow(
      InvalidStorageKeyError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe('listing', () => {
  it('returns the entries the sweep expects, in key order', async () => {
    const older = documentStorageKey('2b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    const newer = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    const { storage } = fakeStorage({
      listObjectsV2: async () => ({
        Contents: [
          { Key: older, Size: 1234, LastModified: new Date('2026-12-01T08:00:00.000Z') },
          { Key: newer, Size: 42, LastModified: '2026-12-10T08:00:00.000Z' },
        ],
      }),
    });

    const entries = await storage.list('documents');

    expect(entries.map((entry) => entry.key)).toEqual([newer, older]);
    expect(entries.map((entry) => entry.sizeBytes)).toEqual([42, 1234]);
    expect(entries.map((entry) => entry.lastModifiedMs)).toEqual([
      Date.parse('2026-12-10T08:00:00.000Z'),
      Date.parse('2026-12-01T08:00:00.000Z'),
    ]);
  });

  it('follows the continuation token until the bucket is exhausted', async () => {
    const pages: Record<string, FakePage> = {
      undefined: {
        Contents: [{ Key: 'documents/1b/a.jpg', Size: 1 }],
        IsTruncated: true,
        NextContinuationToken: 'page-2',
      },
      'page-2': {
        Contents: [{ Key: 'documents/9a/b.jpg', Size: 2 }],
        IsTruncated: true,
        NextContinuationToken: 'page-3',
      },
      'page-3': { Contents: [{ Key: 'documents/aa/c.jpg', Size: 3 }] },
    };
    const seen: (string | undefined)[] = [];
    const { storage } = fakeStorage({
      listObjectsV2: async (token) => {
        seen.push(token);
        return pages[String(token)] as FakePage;
      },
    });

    const entries = await storage.list('documents');

    expect(seen).toEqual([undefined, 'page-2', 'page-3']);
    expect(entries).toHaveLength(3);
  });

  it('stops paging if the service claims truncation without a token', async () => {
    const { storage, calls } = fakeStorage({
      listObjectsV2: async () => ({
        Contents: [{ Key: 'documents/1b/a.jpg', Size: 1 }],
        IsTruncated: true,
      }),
    });

    expect(await storage.list('documents')).toHaveLength(1);
    expect(calls.filter((call) => call.op === 'listObjectsV2')).toHaveLength(1);
  });

  it('leaves out folder markers and an entry with no key', async () => {
    const { storage } = fakeStorage({
      listObjectsV2: async () => ({
        Contents: [
          { Key: 'documents/', Size: 0 },
          { Size: 7 },
          { Key: 'documents/1b/a.jpg', Size: 7, LastModified: new Date(0) },
        ],
      }),
    });

    // A trailing-slash key is a dashboard folder, not an object: `delete` would refuse it,
    // so a sweep that listed it would crash on the way to deleting it.
    expect(await storage.list('documents')).toEqual([
      { key: 'documents/1b/a.jpg', sizeBytes: 7, lastModifiedMs: 0 },
    ]);
  });

  it('reports an unknown modification time as null so the sweep declines to act', async () => {
    const { storage } = fakeStorage({
      listObjectsV2: async () => ({ Contents: [{ Key: 'documents/1b/a.jpg', Size: 7 }] }),
    });

    expect(await storage.list('documents')).toEqual([
      { key: 'documents/1b/a.jpg', sizeBytes: 7, lastModifiedMs: null },
    ]);
  });

  it('asks for the prefix it was given', async () => {
    const { storage, calls } = fakeStorage();

    await storage.list('profile-photos');
    expect(calls[0]?.input).toEqual({ Bucket: BUCKET, Prefix: 'profile-photos' });
  });

  it('refuses a traversal prefix before sending a request', async () => {
    const { storage, calls } = fakeStorage();

    await expect(storage.list('documents/../../')).rejects.toThrow(InvalidStorageKeyError);
    expect(calls).toHaveLength(0);
  });
});

describe('bucket privacy', () => {
  it('never sends a field that could make an object public', async () => {
    const key = documentStorageKey('1b9f0c2a-3b6e-4a17-9c8f-2d4e6b8a0c13', 'jpg');
    const { storage, calls } = fakeStorage({
      headObject: async () => {
        throw notFound();
      },
      getObject: async () => ({ Body: streamOf(Buffer.from('x')) }),
      listObjectsV2: async () => ({ Contents: [] }),
    });

    await storage.put(key, Buffer.from('x'));
    await storage.exists(key);
    await storage.get(key);
    await storage.list('documents');
    await storage.delete(key);

    const allowed = new Set(['Bucket', 'Key', 'Prefix', 'ContinuationToken', 'Body']);
    for (const call of calls) {
      for (const field of Object.keys(call.input)) {
        // An ACL, a grant header or a redirect would all hand the object to anyone with a URL.
        expect(allowed.has(field), `${call.op}.${field}`).toBe(true);
      }
    }

    expect(calls.length).toBeGreaterThan(0);
  });
});

describe('readiness probe', () => {
  it('says ok when the bucket answers', async () => {
    const { storage, calls } = fakeStorage();
    expect(await storage.probe()).toBe('ok');
    expect(calls[0]?.input).toEqual({ Bucket: BUCKET });
  });

  it('says missing when the bucket does not exist', async () => {
    const { storage } = fakeStorage({
      headBucket: async () => {
        throw notFound('NoSuchBucket');
      },
    });
    expect(await storage.probe()).toBe('missing');
  });

  it('says not_writable for refused credentials and for anything unreachable', async () => {
    const refused = fakeStorage({
      headBucket: async () => {
        throw forbidden();
      },
    });
    const unreachable = fakeStorage({
      headBucket: async () => {
        throw new Error('getaddrinfo ENOTFOUND nowhere.invalid');
      },
    });

    // Readiness is about whether an upload would work, and neither answer lets one through.
    expect(await refused.storage.probe()).toBe('not_writable');
    expect(await unreachable.storage.probe()).toBe('not_writable');
  });
});

describe('client configuration', () => {
  it('uses path-style addressing only when a custom endpoint is set', () => {
    const supabase = s3ClientOptions({
      ...CONFIG,
      endpoint: 'https://abcdefghijklmnop.supabase.co/storage/v1/s3',
    });
    const aws = s3ClientOptions(CONFIG);

    // Supabase serves /storage/v1/s3/<bucket>/<key>; virtual-host style would resolve a
    // DNS name that does not exist, which reads as a network fault rather than a bad line.
    expect(supabase.forcePathStyle).toBe(true);
    expect(supabase.endpoint).toBe('https://abcdefghijklmnop.supabase.co/storage/v1/s3');
    expect(aws.forcePathStyle).toBeUndefined();
    expect('endpoint' in aws).toBe(false);
  });

  it('hands the credentials to the signer and repeats the region', () => {
    const settings = s3ClientOptions({ ...CONFIG, region: 'ap-southeast-1' });

    expect(settings.region).toBe('ap-southeast-1');
    expect(settings.credentials).toEqual({
      accessKeyId: FAKE_ACCESS_KEY_ID,
      secretAccessKey: FAKE_SECRET_ACCESS_KEY,
    });
  });
});

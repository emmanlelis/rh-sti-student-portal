import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type DeleteObjectCommandInput,
  type GetObjectCommandInput,
  type HeadBucketCommandInput,
  type HeadObjectCommandInput,
  type ListObjectsV2CommandInput,
  type PutObjectCommandInput,
} from '@aws-sdk/client-s3';

import {
  StorageObjectConflictError,
  StorageObjectMissingError,
  assertValidStorageKey,
  type StorageEntry,
  type StorageKey,
  type StorageProvider,
} from './provider.js';

/**
 * S3-compatible implementation of {@link StorageProvider} - the Supabase Storage bucket.
 *
 * The bucket stays private, exactly as the local directory is private: nothing here builds
 * a URL, signs a request for a browser, or sets an ACL. Bytes reach a student or an
 * administrator only through the authorised streaming endpoint, which calls `get()`. That is
 * the same property the disk provider claims, so the requirement survives the move off the
 * laptop rather than becoming a bucket policy somebody has to remember to configure.
 *
 * Supabase exposes S3 semantics, not the S3 URL space, so the key stored in
 * `student_documents.storage_key` is the object key inside the bucket and needs no rewriting
 * - which is the whole reason the column was never a path or a URL.
 */

/** The validated environment this provider needs; produced by `config/storage-settings.ts`. */
export type S3StorageConfig = {
  readonly bucket: string;
  readonly region: string;
  /** Custom S3-compatible endpoint (Supabase, MinIO); null addresses AWS itself. */
  readonly endpoint: string | null;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
};

export type S3StorageOptions = S3StorageConfig & {
  /** Injectable so the suite can drive the provider without a network. */
  readonly api?: S3Api;
};

/** One page of a listing, narrowed to the three fields this provider reads. */
type ListPage = {
  readonly Contents?: readonly {
    readonly Key?: string;
    readonly Size?: number;
    readonly LastModified?: Date | string | number;
  }[];
  readonly IsTruncated?: boolean;
  readonly NextContinuationToken?: string;
};

/**
 * The five calls the provider makes, named after the commands that carry them.
 *
 * Declared instead of using `S3Client` directly for two reasons: the tests substitute a
 * recording fake, and the provider's own surface stays five requests wide, so an upgrade of
 * the SDK cannot quietly give it a new one to depend on.
 */
export type S3Api = {
  headBucket(input: HeadBucketCommandInput): Promise<unknown>;
  headObject(input: HeadObjectCommandInput): Promise<unknown>;
  putObject(input: PutObjectCommandInput): Promise<unknown>;
  getObject(input: GetObjectCommandInput): Promise<{ Body?: unknown }>;
  deleteObject(input: DeleteObjectCommandInput): Promise<unknown>;
  listObjectsV2(input: ListObjectsV2CommandInput): Promise<ListPage>;
};

/**
 * The client configuration, as a pure function so the two decisions in it are testable
 * without constructing a client: the credentials go to the signer and nowhere else, and a
 * custom endpoint means path-style addressing. Supabase's S3 endpoint only serves
 * `/{bucket}/{key}`; virtual-host style would ask for a DNS name that does not exist, which
 * reads as a networking fault rather than as the wrong line in a config file.
 */
export function s3ClientOptions(config: S3StorageConfig): {
  readonly region: string;
  readonly endpoint?: string;
  readonly forcePathStyle?: boolean;
  readonly credentials: { readonly accessKeyId: string; readonly secretAccessKey: string };
} {
  return {
    region: config.region,
    ...(config.endpoint === null
      ? {}
      : { endpoint: config.endpoint, forcePathStyle: true as const }),
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  };
}

function createS3Api(config: S3StorageConfig): S3Api {
  const client = new S3Client(s3ClientOptions(config));

  return {
    headBucket: (input) => client.send(new HeadBucketCommand(input)),
    headObject: (input) => client.send(new HeadObjectCommand(input)),
    putObject: (input) => client.send(new PutObjectCommand(input)),
    getObject: async (input) => {
      const output = await client.send(new GetObjectCommand(input));
      return { Body: output.Body };
    },
    deleteObject: (input) => client.send(new DeleteObjectCommand(input)),
    listObjectsV2: (input) => client.send(new ListObjectsV2Command(input)),
  };
}

/** S3 exceptions name themselves on `name` (or `Code`) and carry the status on `$metadata`. */
function errorSignal(error: unknown): { name: string; status: number | undefined } {
  const source = (error ?? {}) as {
    name?: unknown;
    Code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const name = typeof source.name === 'string' ? source.name : '';
  const code = typeof source.Code === 'string' ? source.Code : '';
  const status =
    typeof source.$metadata?.httpStatusCode === 'number'
      ? source.$metadata.httpStatusCode
      : undefined;

  return { name: code || name, status };
}

/**
 * A missing object arrives as `NoSuchKey` from GetObject and as `NotFound` from HeadObject,
 * both with a 404. 404 is included because a gateway in front of an S3-compatible service can
 * answer that and drop the wire code, and treating the object as absent is then still right.
 */
function isMissing(error: unknown): boolean {
  const { name, status } = errorSignal(error);
  return name === 'NoSuchKey' || name === 'NotFound' || status === 404;
}

/**
 * `Body` is optional in the response type, and a 0-byte object is legal in a bucket. The SDK
 * mixes `transformToByteArray` onto the Node readable, so no stream plumbing is imported here.
 */
async function readBody(body: unknown): Promise<Buffer> {
  if (body === undefined || body === null) return Buffer.alloc(0);
  const stream = body as { transformToByteArray(): Promise<Uint8Array> };
  return Buffer.from(await stream.transformToByteArray());
}

function timestampMs(value: Date | string | number | undefined): number | null {
  if (value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** The provider plus the bucket probe. */
export type S3StorageProvider = StorageProvider & {
  /** HeadBucket, mapped onto the three states `/health/ready` already reports. */
  probe(): Promise<'ok' | 'missing' | 'not_writable'>;
};

export function createS3Storage(options: S3StorageOptions): S3StorageProvider {
  const { bucket } = options;
  const api = options.api ?? createS3Api(options);

  /**
   * Every entry point starts here. The allowlist is the disk provider's, applied unchanged so
   * that a key about to name an object in the bucket holding every photograph the school has
   * taken is checked by one rule and not by two that can drift.
   */

  async function exists(key: StorageKey): Promise<boolean> {
    assertValidStorageKey(key);
    try {
      await api.headObject({ Bucket: bucket, Key: key });
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  return {
    kind: 's3',

    /**
     * Head then Put, which is the same best-effort check-then-write the disk provider uses.
     * Two concurrent uploads of one key could both pass the head; keys are per-document uuids
     * handed out by this codebase, so the window has no second actor, and the bucket's version
     * history keeps even that case recoverable.
     */
    async put(key, body) {
      assertValidStorageKey(key);

      if (await exists(key)) {
        throw new StorageObjectConflictError(key);
      }

      await api.putObject({ Bucket: bucket, Key: key, Body: body });
    },

    async get(key) {
      assertValidStorageKey(key);
      try {
        const output = await api.getObject({ Bucket: bucket, Key: key });
        return await readBody(output.Body);
      } catch (error) {
        if (isMissing(error)) throw new StorageObjectMissingError(key);
        throw error;
      }
    },

    exists,

    /**
     * No exists-check, and no error mapping: DeleteObject answers 204 whether or not the key
     * was there, so idempotence is a property of the protocol rather than of this code. A
     * genuine 404 here means the *bucket* is gone, which must not be swallowed as success.
     */
    async delete(key) {
      assertValidStorageKey(key);
      await api.deleteObject({ Bucket: bucket, Key: key });
    },

    async list(prefix) {
      if (prefix.length > 0) assertValidStorageKey(prefix);
      const entries: StorageEntry[] = [];
      let token: string | undefined;

      for (;;) {
        const page = await api.listObjectsV2({ Bucket: bucket, Prefix: prefix, ContinuationToken: token });

        for (const object of page.Contents ?? []) {
          // A key ending in `/` is a folder marker from the storage dashboard: not an
          // object this system wrote, and one `delete()` would refuse on the allowlist.
          if (!object.Key || object.Key.endsWith('/')) continue;
          entries.push({
            key: object.Key,
            sizeBytes: object.Size ?? 0,
            lastModifiedMs: timestampMs(object.LastModified),
          });
        }

        if (!page.IsTruncated || !page.NextContinuationToken) break;
        token = page.NextContinuationToken;
      }

      return entries.sort((a, b) => (a.key < b.key ? -1 : 1));
    },

    async probe() {
      try {
        await api.headBucket({ Bucket: bucket });
        return 'ok';
      } catch (error) {
        // Anything else - refused, unreachable, mis-signed - means uploads cannot use this
        // bucket right now, which is the state readiness is being asked about.
        return isMissing(error) ? 'missing' : 'not_writable';
      }
    },
  };
}

import type { S3StorageConfig } from '../services/storage/s3.js';

/**
 * Where the bytes of a student's photograph live, decided once at boot.
 *
 * `STORAGE_PROVIDER` is the switch the pilot needs: the laptop keeps the private directory,
 * the hosted API puts the same keys in a Supabase bucket. Validation happens here rather than
 * at the first upload because the failure this prevents is a half-configured process that
 * accepts applications and then cannot store the file - a student-visible error whose cause is
 * a missing line in an environment file. Each message names the key and the value that needs
 * it; none of them quotes a credential, because this text goes to the boot log.
 *
 * A pure module for the same reason as `trust-proxy.ts`: the rules are testable as written,
 * and `config/env.ts` stays the place that reads `process.env`.
 */

export const STORAGE_PROVIDERS = ['local-disk', 's3'] as const;
export type StorageProviderKind = (typeof STORAGE_PROVIDERS)[number];

/** The storage-related values, after `EnvSchema` has trimmed them. */
export type StorageEnvFields = {
  readonly STORAGE_PROVIDER: string;
  readonly S3_BUCKET?: string;
  readonly S3_REGION?: string;
  readonly S3_ENDPOINT_URL?: string;
  readonly S3_ACCESS_KEY_ID?: string;
  readonly S3_SECRET_ACCESS_KEY?: string;
};

export type StorageSettings =
  | { readonly kind: 'local-disk'; readonly s3: null }
  | { readonly kind: 's3'; readonly s3: S3StorageConfig };

/**
 * S3 bucket naming: 3-63 characters of lowercase letters, digits, dot or hyphen, starting and
 * ending alphanumeric. A bucket name is not configurable at runtime, so a stray uppercase
 * letter or an underscore is worth a boot message instead of an opaque request error later.
 */
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

function required(source: StorageEnvFields, key: keyof StorageEnvFields): string {
  const value = source[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : '';
}

function endpointUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `S3_ENDPOINT_URL is not a URL: "${raw}". Use the bucket endpoint, e.g. ` +
        'https://<project-ref>.storage.supabase.co/storage/v1/s3.',
    );
  }

  // The access key and the signature go in the request itself, so plain http transmits both.
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `S3_ENDPOINT_URL must use https: (got "${parsed.protocol}//${parsed.host}"). ` +
        'Credentials must not be sent in the clear.',
    );
  }

  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error(
      'S3_ENDPOINT_URL must be an origin with an optional path - no query string or fragment.',
    );
  }

  return raw;
}

export function resolveStorageSettings(source: StorageEnvFields): StorageSettings {
  const provider = source.STORAGE_PROVIDER.trim().toLowerCase();

  if (!STORAGE_PROVIDERS.includes(provider as StorageProviderKind)) {
    throw new Error(
      `STORAGE_PROVIDER must be one of: ${STORAGE_PROVIDERS.join(', ')} (got "${provider}").`,
    );
  }

  if (provider === 'local-disk') return { kind: 'local-disk', s3: null };

  const missing = (['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const)
    .filter((key) => required(source, key).length === 0)
    .map((key) => `${key} is not set`);

  const bucket = required(source, 'S3_BUCKET');
  if (bucket.length > 0 && !BUCKET_PATTERN.test(bucket)) {
    missing.push(
      `S3_BUCKET="${bucket}" is not a valid bucket name (3-63 lowercase letters, digits, dot or hyphen)`,
    );
  }
  if (bucket.includes('..')) {
    missing.push('S3_BUCKET must not contain two consecutive dots');
  }

  const endpoint = required(source, 'S3_ENDPOINT_URL');
  if (missing.length > 0) {
    throw new Error(
      `STORAGE_PROVIDER is "s3" but the storage is not fully configured:\n` +
        missing.map((line) => `  - ${line}`).join('\n'),
    );
  }

  return {
    kind: 's3',
    s3: {
      bucket,
      region: required(source, 'S3_REGION'),
      endpoint: endpoint.length > 0 ? endpointUrl(endpoint) : null,
      accessKeyId: required(source, 'S3_ACCESS_KEY_ID'),
      secretAccessKey: required(source, 'S3_SECRET_ACCESS_KEY'),
    },
  };
}

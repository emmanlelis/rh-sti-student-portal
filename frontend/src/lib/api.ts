export type ApiErrorBody = {
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly details?: readonly { path: string; message: string }[];
  };
};

export type FieldIssue = { readonly path: string; readonly message: string };

/**
 * Failed API responses are thrown as a typed error so query states can distinguish
 * "the server said no" from "the server is unreachable", which need different copy
 * on screen.
 */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: readonly FieldIssue[];

  constructor(status: number, code: string, message: string, details: readonly FieldIssue[] = []) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Empty by default: the dev server proxies /api to the backend, keeping requests same-origin. */
const baseUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';

export async function apiGet<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    credentials: 'include',
    headers: { Accept: 'application/json' },
    ...init,
  });

  const payload = (await response.json().catch(() => null)) as ApiErrorBody | null;

  if (!response.ok) {
    throw new ApiRequestError(
      response.status,
      payload?.error?.code ?? 'UNKNOWN_ERROR',
      payload?.error?.message ?? `Request failed with status ${response.status}.`,
      payload?.error?.details ?? [],
    );
  }

  return payload as T;
}

export function isOfflineError(error: unknown): boolean {
  return !(error instanceof ApiRequestError);
}

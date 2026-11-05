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

/**
 * The access token lives here and nowhere else.
 *
 * Not localStorage and not a value the client can read from a cookie: the token is
 * short-lived, and anything that outlives the tab outlives the decision to sign out. Only
 * the session layer calls `setAccessToken`, which is why no request has to hunt for it.
 */
let accessToken: string | null = null;

export function setAccessToken(token: string | null): void {
  accessToken = token;
}

const TOKEN_EXPIRED = 'TOKEN_EXPIRED';
const UNAUTHORIZED = 'UNAUTHORIZED';

/**
 * Called when a request was rejected because its token is dead. It returns true when a new
 * token is in hand, and the request is replayed once.
 */
let tokenRejected: () => Promise<boolean> = () => Promise.resolve(false);

let renewalInFlight: Promise<boolean> | null = null;

/**
 * One refresh at a time, however many requests fail at once.
 *
 * The backend rotates the refresh token and revokes the whole family when it sees a value
 * used twice. Three parallel requests holding the same stale token would otherwise fire
 * three refreshes and burn the session down by accident.
 */
function renewToken(): Promise<boolean> {
  renewalInFlight ??= tokenRejected().finally(() => {
    renewalInFlight = null;
  });
  return renewalInFlight;
}

export function setTokenRejectedHandler(handler: () => Promise<boolean>): void {
  tokenRejected = handler;
}

type RequestOptions = {
  readonly method?: 'GET' | 'POST';
  readonly body?: unknown;
  /**
   * The auth endpoints are called with no bearer header and no recovery, because the request
   * that mints a token cannot depend on having one - and a refresh that fails is the answer,
   * not a signal to try refreshing.
   */
  readonly anonymous?: boolean;
};

function headersFor(options: RequestOptions): Headers {
  const headers = new Headers({ Accept: 'application/json' });
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (!options.anonymous && accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  return headers;
}

async function toError(response: Response): Promise<ApiRequestError> {
  const payload = (await response.json().catch(() => null)) as ApiErrorBody | null;
  return new ApiRequestError(
    response.status,
    payload?.error?.code ?? 'UNKNOWN_ERROR',
    payload?.error?.message ?? `Request failed with status ${response.status}.`,
    payload?.error?.details ?? [],
  );
}

function worthRefreshing(error: ApiRequestError): boolean {
  // INVALID_CREDENTIALS and ACCOUNT_DISABLED also answer 401, and refreshing would be a
  // slow way of arriving back at the same refusal. Only a token the server says is dead -
  // or one it never accepted - is worth recovering.
  return error.status === 401 && (error.code === TOKEN_EXPIRED || error.code === UNAUTHORIZED);
}

async function exchange(path: string, options: RequestOptions): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers: headersFor(options),
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

/**
 * One request, with the token's whole life handled inside it: a rejected token gets one
 * refresh and one replay, and nothing more.
 *
 * A failure body is read exactly once, because a `Response` stream cannot be parsed twice -
 * which is why the decision to retry or to throw happens here rather than in the callers.
 */
async function send(path: string, options: RequestOptions): Promise<Response> {
  let response = await exchange(path, options);
  if (response.ok || options.anonymous) return response;

  const error = await toError(response);
  if (!accessToken || !worthRefreshing(error)) throw error;

  if (!(await renewToken())) throw error;

  response = await exchange(path, options);
  if (!response.ok) throw await toError(response);
  return response;
}

async function requestJson<T>(path: string, options: RequestOptions): Promise<T> {
  const response = await send(path, options);

  // Reached only for an anonymous request that failed: an authorised failure has already
  // been read and thrown inside `send`.
  if (!response.ok) throw await toError(response);

  // 204 has no body, and reading one would throw on an empty stream.
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function apiGet<T>(path: string): Promise<T> {
  return requestJson<T>(path, {});
}

export function apiPost<T>(
  path: string,
  body?: unknown,
  options?: { readonly anonymous?: boolean },
): Promise<T> {
  return requestJson<T>(path, {
    method: 'POST',
    ...(body === undefined ? {} : { body }),
    ...(options?.anonymous ? { anonymous: true } : {}),
  });
}

/**
 * Authorised file bytes.
 *
 * `/documents/:id/content` is bearer-only by design - there is no public path to a stored
 * photograph - so an `<img src>` cannot reach it. The caller gets a Blob to hang an object
 * URL on and is responsible for revoking it.
 */
export async function apiGetBlob(path: string): Promise<Blob> {
  const response = await send(path, {});
  if (!response.ok) throw await toError(response);
  return response.blob();
}

export function isOfflineError(error: unknown): boolean {
  return !(error instanceof ApiRequestError);
}

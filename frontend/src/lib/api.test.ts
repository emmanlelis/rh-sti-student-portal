import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiRequestError,
  apiDelete,
  apiGet,
  apiGetBlob,
  apiPatch,
  apiPost,
  apiPostForm,
  isOfflineError,
  setAccessToken,
  setTokenRejectedHandler,
} from './api';

/**
 * The session plumbing of the API client, tested without a browser.
 *
 * These are the rules the screens silently depend on: the bearer header is attached to
 * everything except the auth endpoints, a dead token is recovered exactly once, and a
 * refusal that is not about the token is never answered with a refresh.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function unauthorized(code: string): Response {
  return jsonResponse({ error: { code, message: `${code} from the stub.` } }, 401);
}

function headerOf(call: unknown[] | undefined, name: string): string | null {
  const init = call?.[1] as RequestInit | undefined;
  return new Headers(init?.headers).get(name);
}

function bodyOf(call: unknown[] | undefined): unknown {
  return (call?.[1] as RequestInit | undefined)?.body;
}

const fetchMock = vi.fn();

/**
 * The upload path is XMLHttpRequest, because `fetch` reports no upload progress - and Node
 * has no XHR at all. This fake is the smallest thing that keeps the promise honest: it records
 * the headers and the `FormData` the code actually handed it, replays a scripted list of
 * outcomes, and fires real progress events so the fractions a student sees are observed
 * rather than assumed.
 */
type UploadOutcome = {
  readonly status: number;
  readonly body?: unknown;
  readonly bodyText?: string;
  /** Bytes sent, as fractions of the whole, in order. */
  readonly progress?: readonly number[];
  readonly networkError?: boolean;
};

class FakeRequest extends EventTarget {
  readonly upload = new EventTarget();
  readonly requestHeaders = new Map<string, string>();
  method = '';
  url = '';
  withCredentials = false;
  status = 0;
  responseText = '';
  form: FormData | undefined;

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.requestHeaders.set(name, value);
  }

  send(form: FormData): void {
    uploads.push(this);
    this.form = form;

    const outcome = outcomes.shift() ?? { status: 500, bodyText: '' };
    queueMicrotask(() => {
      // The scripted fractions come back as `loaded / total`, so only exact quarters of this
      // 1024-byte total survive the rounding.
      for (const fraction of outcome.progress ?? []) {
        this.upload.dispatchEvent(
          Object.assign(new Event('progress'), {
            lengthComputable: true,
            loaded: Math.round(fraction * 1024),
            total: 1024,
          }),
        );
      }

      if (outcome.networkError) {
        this.dispatchEvent(new Event('error'));
        return;
      }

      this.status = outcome.status;
      this.responseText =
        outcome.bodyText ?? (outcome.body === undefined ? '' : JSON.stringify(outcome.body));
      this.dispatchEvent(new Event('load'));
    });
  }
}

let uploads: FakeRequest[] = [];
let outcomes: UploadOutcome[] = [];

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('XMLHttpRequest', FakeRequest);
  uploads = [];
  outcomes = [];
  setAccessToken(null);
  setTokenRejectedHandler(() => Promise.resolve(false));
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the bearer header', () => {
  it('goes on ordinary requests and not on the auth endpoints', async () => {
    // A fresh Response per call: a body can only be read once, and `mockResolvedValue` would
    // hand the same already-read object to the second request.
    fetchMock.mockImplementation(async () => jsonResponse({ user: { id: 'u-1' } }));
    setAccessToken('token-9');

    await apiGet('/api/v1/auth/me');
    expect(headerOf(fetchMock.mock.calls[0], 'Authorization')).toBe('Bearer token-9');

    await apiPost('/api/v1/auth/login', { email: 'a@b.c', password: 'x' }, { anonymous: true });
    expect(headerOf(fetchMock.mock.calls[1], 'Authorization')).toBeNull();
  });

  it('is absent when there is no token yet', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ items: [] }));

    await apiGet('/api/v1/review/queue');
    expect(headerOf(fetchMock.mock.calls[0], 'Authorization')).toBeNull();
  });

  it('asks for JSON and sends cookies', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));

    await apiGet('/api/v1/applications');
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;

    expect(headerOf(fetchMock.mock.calls[0], 'Accept')).toBe('application/json');
    expect(init.credentials).toBe('include');
  });
});

describe('a request that carries a body', () => {
  it('is sent as JSON with the method the endpoint expects', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ application: { id: 'a-1' } }));

    await apiPost('/api/v1/applications/a-1/decision', { decision: 'approve' });

    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).method).toBe('POST');
    expect(headerOf(fetchMock.mock.calls[0], 'Content-Type')).toBe('application/json');
    expect(bodyOf(fetchMock.mock.calls[0])).toBe('{"decision":"approve"}');
  });

  it('sends no body and no content type when there is nothing to send', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await expect(
      apiPost('/api/v1/auth/logout', undefined, { anonymous: true }),
    ).resolves.toBeUndefined();
    expect(bodyOf(fetchMock.mock.calls[0])).toBeUndefined();
    expect(headerOf(fetchMock.mock.calls[0], 'Content-Type')).toBeNull();
  });
});

describe('a rejected access token', () => {
  it('is refreshed once and the request replayed with the new token', async () => {
    fetchMock
      .mockResolvedValueOnce(unauthorized('TOKEN_EXPIRED'))
      .mockResolvedValueOnce(jsonResponse({ value: 1 }));

    const renew = vi.fn(async () => {
      setAccessToken('token-fresh');
      return true;
    });
    setTokenRejectedHandler(renew);
    setAccessToken('token-stale');

    await expect(apiGet('/api/v1/documents/d-1')).resolves.toEqual({ value: 1 });

    expect(renew).toHaveBeenCalledTimes(1);
    expect(headerOf(fetchMock.mock.calls[1], 'Authorization')).toBe('Bearer token-fresh');
  });

  it('shares one refresh between requests that all fail at once', async () => {
    // Two screens ask for data with the same dead token. The refresh token is rotated on use
    // and a value presented twice revokes the whole family, so one renewal must serve both.
    fetchMock
      .mockResolvedValueOnce(unauthorized('TOKEN_EXPIRED'))
      .mockResolvedValueOnce(unauthorized('TOKEN_EXPIRED'))
      .mockResolvedValueOnce(jsonResponse({ page: 1 }))
      .mockResolvedValueOnce(jsonResponse({ page: 2 }));

    let release: ((value: boolean) => void) | undefined;
    const renew = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    setTokenRejectedHandler(renew);
    setAccessToken('token-stale');

    const first = apiGet('/api/v1/applications');
    const second = apiGet('/api/v1/review/queue');

    // A timer is a macrotask, so it cannot fire before both request chains have reached the
    // renewal - which is what makes this a test of "one refresh", not of scheduling luck.
    setTimeout(() => release?.(true), 0);

    await expect(Promise.all([first, second])).resolves.toEqual([{ page: 1 }, { page: 2 }]);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('throws the server answer when the session cannot be renewed', async () => {
    fetchMock.mockResolvedValueOnce(unauthorized('TOKEN_EXPIRED'));
    setTokenRejectedHandler(() => Promise.resolve(false));
    setAccessToken('token-stale');

    await expect(apiGet('/api/v1/applications')).rejects.toMatchObject({
      status: 401,
      code: 'TOKEN_EXPIRED',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws without refreshing when the refusal is not about the token', async () => {
    fetchMock.mockResolvedValueOnce(unauthorized('INVALID_CREDENTIALS'));

    const renew = vi.fn(async () => true);
    setTokenRejectedHandler(renew);
    setAccessToken('token-stale');

    await expect(apiGet('/api/v1/applications')).rejects.toBeInstanceOf(ApiRequestError);
    expect(renew).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never retries an auth endpoint, because that request is the renewal', async () => {
    fetchMock.mockResolvedValueOnce(unauthorized('TOKEN_EXPIRED'));

    const renew = vi.fn(async () => true);
    setTokenRejectedHandler(renew);
    setAccessToken('token-stale');

    await expect(
      apiPost('/api/v1/auth/refresh', undefined, { anonymous: true }),
    ).rejects.toMatchObject({ status: 401 });
    expect(renew).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces the validation details a decision request gets back', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: 'VALIDATION_FAILED',
            message: 'Check the form.',
            details: [{ path: 'reason', message: 'Say what needs to be corrected.' }],
          },
        },
        422,
      ),
    );
    setAccessToken('token-1');

    const error = await apiPost('/api/v1/applications/a-1/decision', {
      decision: 'reject',
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).details).toEqual([
      { path: 'reason', message: 'Say what needs to be corrected.' },
    ]);
  });

  it('keeps a failure with no readable body as a status, not a parse crash', async () => {
    fetchMock.mockResolvedValue(new Response('<html>gateway down</html>', { status: 502 }));
    setAccessToken('token-1');

    await expect(apiGet('/api/v1/applications')).rejects.toMatchObject({
      status: 502,
      code: 'UNKNOWN_ERROR',
    });
  });
});

describe('authorised bytes', () => {
  it('fetches an image with the token and hands back the blob', async () => {
    fetchMock.mockResolvedValue(new Response(new Blob(['pixels'], { type: 'image/jpeg' })));
    setAccessToken('token-7');

    const blob = await apiGetBlob('/api/v1/documents/d-1/content');

    expect(headerOf(fetchMock.mock.calls[0], 'Authorization')).toBe('Bearer token-7');
    expect(blob.type).toBe('image/jpeg');
    await expect(blob.text()).resolves.toBe('pixels');
  });

  it('refuses to read bytes for a request the server rejected', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 'FORBIDDEN', message: 'No.' } }, 403),
    );
    setAccessToken('token-7');

    await expect(apiGetBlob('/api/v1/documents/d-1/content')).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
  });
});

describe('a partial change', () => {
  it('is sent as PATCH with only the fields the form holds', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ application: { id: 'a-1' } }));
    setAccessToken('token-3');

    await apiPatch('/api/v1/applications/a-1', { contactNumber: '09171234567' });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe('PATCH');
    // The refresh cookie has to ride along, or an expired access token ends the session
    // instead of being renewed under the patch.
    expect(init.credentials).toBe('include');
    expect(headerOf(fetchMock.mock.calls[0], 'Content-Type')).toBe('application/json');
    expect(headerOf(fetchMock.mock.calls[0], 'Authorization')).toBe('Bearer token-3');
    expect(bodyOf(fetchMock.mock.calls[0])).toBe('{"contactNumber":"09171234567"}');
  });

  it('is renewed and replayed once, like any other authorised request', async () => {
    fetchMock
      .mockResolvedValueOnce(unauthorized('TOKEN_EXPIRED'))
      .mockResolvedValueOnce(jsonResponse({ application: { id: 'a-1', course: 'BSIT' } }));

    const renew = vi.fn(async () => {
      setAccessToken('token-fresh');
      return true;
    });
    setTokenRejectedHandler(renew);
    setAccessToken('token-stale');

    await expect(apiPatch('/api/v1/applications/a-1', { course: 'BSIT' })).resolves.toMatchObject({
      application: { course: 'BSIT' },
    });

    // The edited value, not an empty patch: a replay that lost the body would silently
    // discard what the student typed.
    expect(renew).toHaveBeenCalledTimes(1);
    expect(headerOf(fetchMock.mock.calls[1], 'Authorization')).toBe('Bearer token-fresh');
    expect(bodyOf(fetchMock.mock.calls[1])).toBe('{"course":"BSIT"}');
  });

  it('reports the server refusal in the same shape as any other request', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 'APPLICATION_NOT_EDITABLE', message: 'Too late.' } }, 409),
    );
    setAccessToken('token-3');

    await expect(apiPatch('/api/v1/applications/a-1', { course: 'BSIT' })).rejects.toMatchObject({
      status: 409,
      code: 'APPLICATION_NOT_EDITABLE',
    });
  });
});

describe('a removal', () => {
  it('is sent as DELETE with nothing to send, and reads 204 as no payload', async () => {
    // The route destroys the row and answers with an empty 204 on purpose, so a client that tried
    // to read what it deleted would be reading a stream that was never written.
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    setAccessToken('token-4');

    await expect(apiDelete('/api/v1/students/s-1')).resolves.toBeUndefined();

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe('DELETE');
    expect(init.credentials).toBe('include');
    expect(bodyOf(fetchMock.mock.calls[0])).toBeUndefined();
    expect(headerOf(fetchMock.mock.calls[0], 'Content-Type')).toBeNull();
    expect(headerOf(fetchMock.mock.calls[0], 'Authorization')).toBe('Bearer token-4');
  });

  it('renews a dead token and replays the same DELETE once', async () => {
    fetchMock
      .mockResolvedValueOnce(unauthorized('TOKEN_EXPIRED'))
      .mockResolvedValue(new Response(null, { status: 204 }));

    const renew = vi.fn(async () => {
      setAccessToken('token-fresh');
      return true;
    });
    setTokenRejectedHandler(renew);
    setAccessToken('token-stale');

    await expect(apiDelete('/api/v1/students/s-1')).resolves.toBeUndefined();

    expect(renew).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).method).toBe('DELETE');
    expect(headerOf(fetchMock.mock.calls[1], 'Authorization')).toBe('Bearer token-fresh');
  });

  it('carries the paperwork refusal through as the server wrote it', async () => {
    // The message is the whole answer this screen gets: it names what is on file and what to do
    // instead, so a client that replaced it with "could not delete" would hide the instruction.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            code: 'ACCOUNT_HAS_PAPERWORK',
            message: 'This account still has 1 card on file, so it cannot be deleted.',
          },
        },
        409,
      ),
    );
    setAccessToken('token-4');

    const renew = vi.fn(async () => true);
    setTokenRejectedHandler(renew);

    await expect(apiDelete('/api/v1/students/s-1')).rejects.toMatchObject({
      status: 409,
      code: 'ACCOUNT_HAS_PAPERWORK',
      message: 'This account still has 1 card on file, so it cannot be deleted.',
    });
    // A refusal about the account is not a refusal of the token, and refreshing would be a slow
    // way of arriving back at the same 409.
    expect(renew).not.toHaveBeenCalled();
  });
});

describe('a multipart upload', () => {
  const form = (): FormData => {
    const body = new FormData();
    body.set('file', new Blob(['pixels'], { type: 'image/png' }), 'photo.png');
    body.set('type', 'photo');
    return body;
  };

  it('carries the token, the cookies and the file part, and returns the metadata', async () => {
    outcomes = [{ status: 201, body: { document: { id: 'd-1', version: 1 } } }];
    setAccessToken('token-5');

    const result = await apiPostForm<{ document: { id: string } }>(
      '/api/v1/applications/a-1/documents',
      form(),
    );

    const request = uploads[0];
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/api/v1/applications/a-1/documents');
    expect(result).toEqual({ document: { id: 'd-1', version: 1 } });
    expect(request?.withCredentials).toBe(true);
    expect(request?.requestHeaders.get('Authorization')).toBe('Bearer token-5');
    expect(request?.requestHeaders.has('Content-Type')).toBe(false);
    expect(request?.form?.get('type')).toBe('photo');
  });

  it('reports the bytes sent as fractions, before the answer arrives', async () => {
    outcomes = [{ status: 201, body: { document: { id: 'd-1' } }, progress: [0.25, 0.5, 1] }];
    setAccessToken('token-5');

    const seen: number[] = [];
    await apiPostForm('/api/v1/applications/a-1/documents', form(), (fraction) =>
      seen.push(fraction),
    );

    expect(seen).toEqual([0.25, 0.5, 1]);
  });

  it('is not sent at all when there is no token to carry', async () => {
    outcomes = [{ status: 201, body: { document: { id: 'd-1' } } }];

    await apiPostForm('/api/v1/applications/a-1/documents', form());
    expect(uploads[0]?.requestHeaders.has('Authorization')).toBe(false);
  });

  it('hands a size refusal back as the server message, without refreshing', async () => {
    outcomes = [
      {
        status: 413,
        body: { error: { code: 'FILE_TOO_LARGE', message: 'The file is over 5 MB.' } },
      },
    ];
    setAccessToken('token-5');

    const renew = vi.fn(async () => true);
    setTokenRejectedHandler(renew);

    const error = await apiPostForm('/api/v1/applications/a-1/documents', form()).catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).status).toBe(413);
    expect((error as ApiRequestError).code).toBe('FILE_TOO_LARGE');
    expect(renew).not.toHaveBeenCalled();
    expect(uploads.length).toBe(1);
  });

  it('renews a dead token and replays the file exactly once', async () => {
    outcomes = [
      { status: 401, body: { error: { code: 'TOKEN_EXPIRED', message: 'Expired.' } } },
      { status: 201, body: { document: { id: 'd-1' } } },
    ];
    setAccessToken('token-stale');

    const renew = vi.fn(async () => {
      setAccessToken('token-fresh');
      return true;
    });
    setTokenRejectedHandler(renew);

    await expect(
      apiPostForm<{ document: { id: string } }>('/api/v1/applications/a-1/documents', form()),
    ).resolves.toEqual({ document: { id: 'd-1' } });

    expect(renew).toHaveBeenCalledTimes(1);
    expect(uploads[0]?.requestHeaders.get('Authorization')).toBe('Bearer token-stale');
    expect(uploads[1]?.requestHeaders.get('Authorization')).toBe('Bearer token-fresh');
    // The replayed request is the same file, not an empty body.
    expect(uploads[1]?.form?.get('type')).toBe('photo');
  });

  it('reads an unreachable server as offline, the same way the panels do', async () => {
    outcomes = [{ status: 0, networkError: true }];
    setAccessToken('token-5');

    const error = await apiPostForm('/api/v1/applications/a-1/documents', form()).catch(
      (cause: unknown) => cause,
    );

    expect(error).not.toBeInstanceOf(ApiRequestError);
    expect(isOfflineError(error)).toBe(true);
  });

  it('keeps an unparseable failure body as a status rather than a parse crash', async () => {
    outcomes = [{ status: 502, bodyText: '<html>gateway down</html>' }];
    setAccessToken('token-5');

    await expect(apiPostForm('/api/v1/applications/a-1/documents', form())).rejects.toMatchObject({
      status: 502,
      code: 'UNKNOWN_ERROR',
    });
  });

  it('tells the student how far it got even when the upload is then refused', async () => {
    // The screen clears its progress bar in the mutation's error callback, which only works
    // if the bar was driven by real events on the way to the refusal.
    outcomes = [
      {
        status: 422,
        progress: [0.25, 0.75],
        body: {
          error: {
            code: 'INVALID_IMAGE',
            message: 'The file is not a JPG or PNG image.',
            details: [{ path: 'file', message: 'The file is not a JPG or PNG image.' }],
          },
        },
      },
    ];
    setAccessToken('token-5');

    const seen: number[] = [];
    const error = await apiPostForm('/api/v1/applications/a-1/documents', form(), (fraction) =>
      seen.push(fraction),
    ).catch((cause: unknown) => cause);

    expect(seen).toEqual([0.25, 0.75]);
    expect((error as ApiRequestError).code).toBe('INVALID_IMAGE');
    expect((error as ApiRequestError).details).toEqual([
      { path: 'file', message: 'The file is not a JPG or PNG image.' },
    ]);
  });

  it('reads an answer with no body as no payload, not as a parse error', async () => {
    outcomes = [{ status: 204 }];
    setAccessToken('token-5');

    await expect(
      apiPostForm('/api/v1/applications/a-1/documents', form()),
    ).resolves.toBeUndefined();
  });
});

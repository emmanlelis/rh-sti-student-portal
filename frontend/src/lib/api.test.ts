import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiRequestError,
  apiGet,
  apiGetBlob,
  apiPost,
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

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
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

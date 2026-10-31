import type { Request } from 'express';

/**
 * Reads one cookie out of the request header.
 *
 * A purpose-built reader is used instead of `cookie-parser` because exactly one
 * cookie is ever needed - the refresh token - and middleware that populates
 * `req.cookies` would extend an Express type the rest of the codebase deliberately
 * leaves untouched.
 */
export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.cookie;
  if (!header) return null;

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;

    const value = part.slice(separator + 1).trim();
    // Strip the optional RFC 6265 wrapping quotes; nothing else is decoded, so a
    // value containing a stray percent sign cannot throw here.
    return (value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value) || null;
  }

  return null;
}

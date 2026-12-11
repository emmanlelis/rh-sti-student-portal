/**
 * Where a signed-in visitor should go, when the URL was asked to decide.
 *
 * A `?next=` is written by the route guard, but anyone can write one in the address bar, and a
 * login screen that obeys it is an open redirect with a friendly name. Only a bare path on this
 * origin counts: `//evil.example` is protocol-relative rather than relative, and a full URL is
 * somebody else's site whatever its scheme.
 */
export function safeNextPath(raw: string | null): string | null {
  if (!raw || !raw.startsWith('/')) return null;

  // The second character decides it: a URL parser treats a backslash as a slash, so `//host` and
  // `/\host` are both protocol-relative and both leave this origin.
  const second = raw.charAt(1);
  return second === '/' || second === '\\' ? null : raw;
}

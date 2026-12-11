import { isIPv4, isIPv6 } from 'node:net';

/**
 * The `trust proxy` setting, decided from one validated configuration line.
 *
 * `request.ip` is what every rate limiter in this API counts, and behind any proxy the socket address is
 * the proxy's. So the setting is a security decision rather than a tuning knob: believed, and a client
 * that sends its own `X-Forwarded-For` is counted wherever it claims to be - a guessing run that spends a
 * thousand addresses instead of one, and an office colleague who can lock the front desk out of sign-in by
 * naming themself; not believed at all, and every student on a hosted portal shares one login budget
 * because the API sees one address - the proxy's.
 *
 * What is accepted therefore has to be anchored to an address: the connection must come from a proxy the
 * operator named before its forwarded header is worth anything. That is `loopback` (the local Caddy in
 * front of the laptop), the other reserved ranges, one published operator's address set (`cloudflare`),
 * or an explicit address or network.
 *
 * What is refused:
 *
 * - `true`, `*`, `all` and any `/0` network - "believe this header from anywhere", which is the
 *   first failure above, and which express-rate-limit itself rejects with `ERR_ERL_PERMISSIVE_TRUST_PROXY`;
 * - a bare number. It reads as "there are N proxies in front of me", but Express implements it as a hop
 *   count with no address test at all, so a client talking to the port directly is believed too. The
 *   message says so, because the value looks so reasonable.
 *
 * A count is fragile in a way an address list is not. `proxy-addr` lays the addresses out from the socket
 * outward - socket, then `X-Forwarded-For` read right to left - and stops at the first one outside the
 * trusted set; when the trusted positions run out, whatever is left is returned without an address test at
 * all. Named addresses make that stop reliable: the student's own address is in neither Cloudflare's ranges
 * nor the platform's, however many claims a client prepends ahead of it, so the walk lands on the student
 * and the padding is dropped. A count believes positions instead, so it believes whoever happens to sit in
 * them: one too many and the answer is a value the client wrote, which buys a guessing run a thousand
 * budgets instead of one and bills a student's mistyped passwords to whoever they named; one too few and
 * everyone lands on the same shared edge address. Neither mistake is visible, because the number stays
 * legal while the chain behind it changes.
 *
 * An unparseable value throws at boot rather than at the first forwarded request: a mistyped network is
 * the failure nobody notices until the lockouts it was meant to prevent happen anyway.
 */

export const DEFAULT_TRUST_PROXY = 'loopback';

/** The ranges `proxy-addr` knows by name, spelled as it spells them. */
const NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

/**
 * Cloudflare's published proxy ranges, read from https://api.cloudflare.com/client/v4/ips on 2026-12-11.
 *
 * A named set rather than something an operator retypes, for two reasons. Render documents its inbound chain
 * as Cloudflare's edge first and the platform's own proxy second, so the outer half of `X-Forwarded-For` *is*
 * a published set of addresses and only the inner hop is unknown; spelling the known half as `cloudflare`
 * leaves exactly one fact - the platform's range - to be measured, instead of burying it under 22 entries.
 * And a hand-copied list fails silently: one dropped /13 leaves a real edge POP untrusted, which reads as a
 * configured deployment and keeps counting the proxy for those visitors.
 *
 * It is a snapshot, not a live fetch. This process has no network dependency at boot, and Cloudflare adds
 * ranges when it adds capacity, so `cloudflare` is re-read from the URL above rather than trusted forever.
 * It is also not sufficient on its own behind a second proxy - see `isCloudflareOnly`.
 */
export const CLOUDFLARE_PROXY_RANGES: readonly string[] = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

/** Names this parser expands into the ranges above. `render` is deliberately absent: no such range is published. */
const NAMED_SETS = new Map<string, readonly string[]>([['cloudflare', CLOUDFLARE_PROXY_RANGES]]);

/** Values that mean "every address on the internet is a proxy". */
const BLANKET_VALUES = new Set(['true', '*', 'all']);

/** Values that mean "there is no proxy at all", which is the honest answer on a bare laptop. */
const NO_PROXY_VALUES = new Set(['false', 'none', 'off']);

export type TrustProxySetting = false | string | string[];

export function parseTrustProxySetting(raw: string | undefined): TrustProxySetting {
  const value = (raw ?? DEFAULT_TRUST_PROXY).trim();

  if (value.length === 0) {
    throw new Error(
      `TRUST_PROXY must not be empty. Use "${DEFAULT_TRUST_PROXY}", "none", or a proxy address.`,
    );
  }

  const lowered = value.toLowerCase();

  if (NO_PROXY_VALUES.has(lowered)) return false;

  if (isHopCount(lowered)) {
    throw new Error(
      `TRUST_PROXY=${value} counts forwarded hops without checking who sent them, so a client that ` +
        'reaches the port itself is trusted too. Name the proxy instead - ' +
        `"${DEFAULT_TRUST_PROXY}", "uniquelocal", or its address or network.`,
    );
  }

  const tokens = lowered.split(',').map((token) => token.trim());

  if (tokens.length === 0 || tokens.some((token) => token.length === 0)) {
    throw new Error(`TRUST_PROXY=${raw} is a list with an empty entry in it.`);
  }

  for (const token of tokens) {
    assertTrustworthy(token);
  }

  /**
   * Named sets become their ranges before Express ever sees them, because `app.set('trust proxy')` knows
   * `loopback` and nothing else - a literal `cloudflare` there is a value that trusts no one.
   */
  const ranges = tokens.flatMap((token) => NAMED_SETS.get(token) ?? [token]);

  return ranges.length === 1 ? ranges[0]! : ranges;
}

/**
 * Whether a *resolved* setting trusts Cloudflare's edge and nothing else.
 *
 * That configuration is correct when Cloudflare is the last hop before this process, and inert when there is
 * another proxy in between: the socket arrives from a range nobody named, so `request.ip` is that proxy's
 * address for every visitor - the same shared budget `loopback` gives on a hosted portal. It is not unsafe,
 * so it is not refused; it is a setting that reads as configured while protecting nothing, which is what the
 * boot log has to say out loud.
 *
 * A hand-typed subset of the same ranges answers the same way, which is fine: the advice is identical.
 */
export function isCloudflareOnly(setting: TrustProxySetting): boolean {
  if (setting === false) return false;

  const entries = Array.isArray(setting) ? setting : [setting];

  return entries.length > 0 && entries.every((entry) => CLOUDFLARE_PROXY_RANGES.includes(entry));
}

function isHopCount(token: string): boolean {
  return /^\d+$/u.test(token);
}

function assertTrustworthy(token: string): void {
  if (BLANKET_VALUES.has(token)) {
    throw new Error(
      `TRUST_PROXY=${token} believes X-Forwarded-For from any address, which lets a client choose the ` +
        'address its own rate limit is counted against.',
    );
  }

  const [address, prefix] = token.split('/');

  if (prefix === undefined) {
    if (NAMED_RANGES.has(token) || NAMED_SETS.has(token)) return;

    if (address === undefined || !(isIPv4(address) || isIPv6(address))) {
      throw new Error(
        `TRUST_PROXY=${token} is not a reserved range (${[...NAMED_RANGES].join(', ')}), a named set (` +
          `${[...NAMED_SETS.keys()].join(', ')}), an IP address or a network.`,
      );
    }

    return;
  }

  if (!/^\d{1,3}$/u.test(prefix)) {
    throw new Error(`TRUST_PROXY=${token} has a network length that is not a number.`);
  }

  const bits = Number(prefix);
  const width = isIPv4(address ?? '') ? 32 : 128;

  if (bits === 0) {
    throw new Error(
      `TRUST_PROXY=${token} is every address in the family, which is the same as trusting the header ` +
        'from anyone.',
    );
  }

  if (bits > width || !(isIPv4(address ?? '') || isIPv6(address ?? ''))) {
    throw new Error(
      `TRUST_PROXY=${token} is not a valid network: ${width === 32 ? 'IPv4' : 'IPv6'} lengths run 1-${width}.`,
    );
  }
}

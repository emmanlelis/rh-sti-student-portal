import express from 'express';
import { isIPv4, isIPv6 } from 'node:net';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import {
  CLOUDFLARE_PROXY_RANGES,
  DEFAULT_TRUST_PROXY,
  isCloudflareOnly,
  parseTrustProxySetting,
  type TrustProxySetting,
} from '../src/config/trust-proxy.js';

/**
 * Who this process is willing to believe about where a request came from.
 *
 * Every rate limit in the API keys on `request.ip`, so the setting behind it decides whether a guessing run
 * spends one budget or a thousand, and whether an honest office is locked out by a stranger three buildings
 * away. What is measured here is the two halves of that decision: the configuration line is refused before it
 * can be loaded (`parseTrustProxySetting`), and what survives actually changes how Express resolves an
 * address - which is the part a typo in a `.env` gets wrong without ever saying so.
 *
 * The refusals are the point of the first block. Each value below is one an operator might reasonably type
 * while following a generic "Express behind proxies" tutorial, and each would hand the client the answer.
 */

const accepted = (value: string): TrustProxySetting => parseTrustProxySetting(value);

describe('the configuration line', () => {
  it('trusts the machine-local proxy unless told otherwise', () => {
    expect(parseTrustProxySetting(undefined)).toBe('loopback');
    expect(DEFAULT_TRUST_PROXY).toBe('loopback');
  });

  it('takes the reserved range names, alone or as a list', () => {
    expect(accepted('loopback')).toBe('loopback');
    expect(accepted('uniquelocal')).toBe('uniquelocal');
    expect(accepted(' loopback, uniquelocal ')).toEqual(['loopback', 'uniquelocal']);
  });

  it('takes an explicit address or network', () => {
    expect(accepted('203.0.113.7')).toBe('203.0.113.7');
    expect(accepted('203.0.113.0/24')).toBe('203.0.113.0/24');
    expect(accepted('fdae:446a:c15a::/48')).toBe('fdae:446a:c15a::/48');
  });

  /**
   * Express has no idea what `cloudflare` means - `proxy-addr` only expands `loopback`, `linklocal` and
   * `uniquelocal` - so the name has to be gone by the time the value reaches `app.set`. Everything else about
   * the answer is an address, which is the only form the walk can test.
   */
  it('expands a published operator set into the ranges themselves', () => {
    const setting = accepted('cloudflare');

    expect(setting).toEqual([...CLOUDFLARE_PROXY_RANGES]);
    expect(CLOUDFLARE_PROXY_RANGES.length).toBeGreaterThan(1);

    for (const entry of CLOUDFLARE_PROXY_RANGES) {
      const [address, prefix] = entry.split('/');
      expect(prefix).toMatch(/^\d+$/u);
      expect(isIPv4(address ?? '') || isIPv6(address ?? '')).toBe(true);
    }
  });

  it('expands the set inside a list and keeps the hop named beside it', () => {
    const setting = accepted('CLOUDFLARE, 198.51.100.0/24');

    expect(setting).toEqual([...CLOUDFLARE_PROXY_RANGES, '198.51.100.0/24']);
    expect(isCloudflareOnly(setting)).toBe(false);
  });

  it('knows a list that names only the outer hop, because that list protects nothing', () => {
    expect(isCloudflareOnly(accepted('cloudflare'))).toBe(true);
    expect(isCloudflareOnly(accepted('cloudflare, 198.51.100.7'))).toBe(false);
    expect(isCloudflareOnly(accepted('loopback'))).toBe(false);
    expect(isCloudflareOnly(false)).toBe(false);
  });

  it('can be turned off, which is the honest answer with no proxy in front', () => {
    expect(accepted('false')).toBe(false);
    expect(accepted('none')).toBe(false);
  });

  it('refuses to believe a forwarded header from every address on earth', () => {
    for (const blanket of ['true', '*', 'all', '0.0.0.0/0', '::/0', '10.0.0.0/0']) {
      expect(() => parseTrustProxySetting(blanket)).toThrow(/TRUST_PROXY/u);
    }
  });

  /**
   * Express reads a number as "N proxies in front of me", but implements it as a hop count with no address
   * test, so the client that reaches the port itself is believed as readily as the real proxy.
   */
  it('refuses a hop count, which is the same mistake spelled differently', () => {
    for (const hops of ['1', '2', '10']) {
      expect(() => parseTrustProxySetting(hops)).toThrow(/without checking who sent them/u);
    }
  });

  it('refuses what it cannot name, instead of defaulting to something plausible', () => {
    for (const junk of [
      '',
      '   ',
      'localhost',
      'render',
      'uniquelocall',
      'cloudflared',
      'cloudflare/',
      'loopback,',
      '203.0.113.0/33',
    ]) {
      expect(() => parseTrustProxySetting(junk)).toThrow(/TRUST_PROXY/u);
    }
  });
});

/**
 * The setting as Express applies it, over a real socket from 127.0.0.1.
 *
 * `req.ip` is where the difference between these two answers shows up, and the only way to read it is to
 * send a request. The apps here are built the way `createApp` builds one - the same value from the same
 * parser into the same `app.set` - so a change in Express' proxy handling lands on this block rather than
 * on a deployment.
 */
describe('the address a client is counted against', () => {
  const echoIp = (setting: TrustProxySetting) => {
    const app = express();
    app.set('trust proxy', setting);
    app.get('/ip', (req, res) => {
      res.json({ ip: req.ip });
    });
    return app;
  };

  const reportedIp = async (setting: TrustProxySetting, forwardedFor: string): Promise<string> => {
    const response = await request(echoIp(setting)).get('/ip').set('X-Forwarded-For', forwardedFor);

    return (response.body as { ip: string }).ip;
  };

  const ipWithoutHeader = async (setting: TrustProxySetting): Promise<string> => {
    const response = await request(echoIp(setting)).get('/ip');

    return (response.body as { ip: string }).ip;
  };

  /**
   * Express applied to a hop count, which `parseTrustProxySetting` refuses. It runs here so the refusal is
   * measured against the answer it prevents rather than being a rule someone found online.
   */
  const ipWithHopCount = async (hops: number, forwardedFor: string): Promise<string> => {
    const app = express();
    app.set('trust proxy', hops);
    app.get('/ip', (req, res) => {
      res.json({ ip: req.ip });
    });

    const response = await request(app).get('/ip').set('X-Forwarded-For', forwardedFor);

    return (response.body as { ip: string }).ip;
  };

  it('uses the forwarded address when the connection came from the trusted range', async () => {
    expect(await reportedIp(accepted('loopback'), '203.0.113.9')).toBe('203.0.113.9');
    expect(await reportedIp(accepted('127.0.0.1'), '203.0.113.9')).toBe('203.0.113.9');
  });

  /**
   * Render's documented chain, with the platform's unpublished proxy standing in as 127.0.0.1: the socket
   * belongs to it, and the Cloudflare edge is the address it appends. Both halves have to be named for the
   * walk to reach the student, which is why the outer hop alone is not a configuration that works.
   */
  const behindBothHops = (): TrustProxySetting => accepted('cloudflare, 127.0.0.1');

  it('lands on the student behind a named chain of proxies', async () => {
    expect(await reportedIp(behindBothHops(), '203.0.113.9, 198.41.128.5')).toBe('203.0.113.9');
    expect(await reportedIp(behindBothHops(), '2001:db8::9, 2606:4700:abcd::1')).toBe(
      '2001:db8::9',
    );
  });

  it('drops the addresses a client prepends ahead of the real chain', async () => {
    // Two claims before the student's, one of them another student's address: the walk stops at the
    // student because no proxy listed wrote either claim.
    expect(await reportedIp(behindBothHops(), '9.9.9.9, 203.0.113.9, 198.41.128.5')).toBe(
      '203.0.113.9',
    );
  });

  it('refuses what a hop count would have answered instead', async () => {
    const padded = '9.9.9.9, 203.0.113.9, 198.41.128.5';

    // One proxy named: the answer is Cloudflare's edge, so a few thousand visitors share a budget.
    expect(await ipWithHopCount(1, '203.0.113.9, 198.41.128.5')).toBe('198.41.128.5');
    // Two positions believed: the client's own claim is the third and becomes the answer.
    expect(await ipWithHopCount(3, padded)).toBe('9.9.9.9');
    // A caller at the port itself is position zero, and its header is believed as the proxy's.
    expect(await ipWithHopCount(2, '203.0.113.9')).toBe('203.0.113.9');
  });

  it('counts the proxy for every visitor when only the outer hop is named', async () => {
    const cloudflareOnly = accepted('cloudflare');

    expect(isCloudflareOnly(cloudflareOnly)).toBe(true);
    expect(await reportedIp(cloudflareOnly, '203.0.113.9, 198.41.128.5')).toMatch(/127\.0\.0\.1$/u);
  });

  it('falls back to the socket when no hop reported an address', async () => {
    expect(await ipWithoutHeader(behindBothHops())).toMatch(/127\.0\.0\.1$/u);
    expect(await ipWithoutHeader(accepted('loopback'))).toMatch(/127\.0\.0\.1$/u);
  });

  it('is not moved by a header that carries no addresses', async () => {
    const setting = behindBothHops();

    expect(await reportedIp(setting, '')).toMatch(/127\.0\.0\.1$/u);
    expect(await reportedIp(setting, ' , ')).toMatch(/127\.0\.0\.1$/u);

    /**
     * The one limit worth stating: `proxy-addr` stops testing at the last entry it needs, so an
     * unparseable leftmost value reaches `req.ip` verbatim once everything behind it is trusted. On the
     * real chain that text sits behind the student's own address, which is in nobody's trust list, so the
     * walk ends before it - and a caller already inside the trusted ranges does not need a header to
     * choose an address. Local `loopback` has always had the same property, for the same reason.
     */
    expect(await reportedIp(setting, 'garbage, 198.41.128.5')).toBe('garbage');
    expect(await reportedIp(accepted('loopback'), 'garbage')).toBe('garbage');
  });

  it('ignores a forwarded address from a connection it was not told to trust', async () => {
    // 127.0.0.1 is not inside 10/8, 172.16/12 or 192.168/16, so the header is decoration: the socket wins.
    expect(await reportedIp(accepted('uniquelocal'), '203.0.113.9')).toMatch(/127\.0\.0\.1$/u);
  });

  it('counts the proxy itself when nothing is trusted', async () => {
    expect(await reportedIp(false, '203.0.113.9')).toMatch(/127\.0\.0\.1$/u);
  });

  it('is what createApp actually installs', () => {
    expect(createApp(null).get('trust proxy')).toBe(parseTrustProxySetting(undefined));
  });
});

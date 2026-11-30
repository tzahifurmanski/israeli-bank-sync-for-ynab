import { describe, it, expect } from 'vitest';
import { requireSameOrigin } from './origin-guard';
import { APP_HOST, routeRequest } from './test-support/route-request';

/** A POST as the app's own page sends it (loopback `Host`), with `headers` on top. */
function post(headers: Record<string, string> = {}): Request {
  return routeRequest('/api/sync', { method: 'POST', headers });
}

const REJECTED = { error: 'cross-origin request rejected' };

describe('requireSameOrigin: the request must be addressed to this machine', () => {
  it('rejects a foreign Host with no browser headers (a DNS-rebound page, or another device)', async () => {
    // What a rebound page really sends: browsers attach no fetch metadata to a plain-http
    // origin that is not localhost, so the foreign Host is the only sign.
    const result = requireSameOrigin(post({ host: 'evil.example:3141' }));

    expect(result?.status).toBe(403);
    expect(await result?.json()).toEqual(REJECTED);
  });

  it('rejects a foreign Host even when the request claims to be same-origin', () => {
    const result = requireSameOrigin(
      post({ host: 'evil.example:3141', 'sec-fetch-site': 'same-origin' })
    );

    expect(result?.status).toBe(403);
  });

  it('rejects a request with no Host header at all', async () => {
    // Not a hypothetical: Next's image optimizer fetches a local `url` by calling the router
    // with the outer request's method and NO headers, so a cross-site
    // `POST /_next/image?url=/api/…` reached this guard looking exactly like this.
    const headerless = new Request(`http://${APP_HOST}/api/credentials/reload`, { method: 'POST' });

    const result = requireSameOrigin(headerless);

    expect(result?.status).toBe(403);
    expect(await result?.json()).toEqual(REJECTED);
  });

  it('allows a loopback Host with no browser headers (curl, the launcher probe)', () => {
    expect(requireSameOrigin(post())).toBeNull();
  });
});

describe('requireSameOrigin: fetch metadata, when the browser sends it, decides', () => {
  it.each(['same-origin', 'none'])('allows sec-fetch-site: %s', (site) => {
    expect(requireSameOrigin(post({ 'sec-fetch-site': site }))).toBeNull();
  });

  it.each(['cross-site', 'same-site'])('rejects sec-fetch-site: %s', async (site) => {
    const result = requireSameOrigin(post({ 'sec-fetch-site': site }));

    expect(result?.status).toBe(403);
    expect(await result?.json()).toEqual(REJECTED);
  });

  it('wins over an Origin header that looks foreign', () => {
    expect(
      requireSameOrigin(post({ 'sec-fetch-site': 'same-origin', origin: 'https://evil.com' }))
    ).toBeNull();
  });

  it('wins over an Origin header that looks local', () => {
    const result = requireSameOrigin(
      post({ 'sec-fetch-site': 'cross-site', origin: 'http://localhost:3141' })
    );

    expect(result?.status).toBe(403);
  });
});

describe('requireSameOrigin: the Origin header, for a browser that sends no fetch metadata', () => {
  /** A request whose `Host` is `host` and whose `Origin` is `origin`, as an old browser sends it. */
  function withOrigin(origin: string, host = APP_HOST): Request {
    return post({ host, origin });
  }

  it.each([
    ['localhost:3141', 'http://localhost:3141'],
    ['127.0.0.1:3141', 'http://127.0.0.1:3141'],
    ['[::1]:3141', 'http://[::1]:3141'],
    ['localhost:9999', 'http://localhost:9999'],
  ])('allows Host %s with the identical origin %s', (host, origin) => {
    expect(requireSameOrigin(withOrigin(origin, host))).toBeNull();
  });

  it.each([
    ['the same host on another port', 'http://localhost:3000'],
    ['another loopback name on the same port', 'http://127.0.0.1:3141'],
    ['a non-http scheme', 'tauri://localhost'],
    ['https on the same host and port (the app is plain http)', 'https://localhost:3141'],
    ['a foreign site', 'https://evil.com'],
    ['a look-alike host', 'http://localhost.evil.com:3141'],
    ['a trailing path', 'http://localhost:3141/'],
    ['a string that is not a URL', 'not-a-url'],
    ['the opaque origin "null" (sandboxed iframe, file:)', 'null'],
  ])('rejects %s: %s', (_why, origin) => {
    expect(requireSameOrigin(withOrigin(origin))?.status).toBe(403);
  });
});

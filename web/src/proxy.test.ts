// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from './proxy';
import { APP_HOST } from './lib/test-support/route-request';

/**
 * The URL stays on loopback in every case, because that is what Next hands a proxy: the
 * client's own name for the server is only in the `Host` header (see `./lib/host-guard`).
 */
function request(path: string, headers: Record<string, string>, method = 'GET'): NextRequest {
  return new NextRequest(`http://${APP_HOST}${path}`, { method, headers });
}

/** `NextResponse.next()` marks itself with this header; anything else is a real response. */
function passedThrough(response: Response): boolean {
  return response.headers.get('x-middleware-next') === '1';
}

const HOST_REJECTED = { error: 'request rejected: unexpected Host header' };
const CROSS_SITE_REJECTED = { error: 'cross-origin request rejected' };

describe('proxy: the Host header must be a loopback name', () => {
  it.each([
    '/api/sessions',
    '/api/sessions/abc',
    '/api/dashboard',
    '/',
    '/review',
    '/_next/static/x.js',
  ])('answers 403 to GET %s when the Host is a foreign name', async (path) => {
    const response = proxy(request(path, { host: 'evil.example:3141' }));

    expect(response.status).toBe(403);
    // The exact body: the rejected name, which the caller chose, is never echoed.
    expect(await response.json()).toEqual(HOST_REJECTED);
  });

  it('answers 403 to a mutating request with a foreign Host and no browser headers (curl on the network)', () => {
    const response = proxy(request('/api/sync', { host: '192.168.1.10:3141' }, 'POST'));

    expect(response.status).toBe(403);
  });

  it('answers 403 when there is no Host header', async () => {
    const response = proxy(request('/api/sessions', {}));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(HOST_REJECTED);
  });

  it.each(['localhost:3141', '127.0.0.1:3141', '[::1]:3141', 'localhost:3142'])(
    'lets a request through when the Host is %s',
    (host) => {
      expect(passedThrough(proxy(request('/api/sessions', { host })))).toBe(true);
      expect(passedThrough(proxy(request('/', { host })))).toBe(true);
    }
  );

  it('checks the Host before the fetch metadata', async () => {
    const response = proxy(
      request('/api/sessions', { host: 'evil.example:3141', 'sec-fetch-site': 'same-origin' })
    );

    expect(await response.json()).toEqual(HOST_REJECTED);
  });
});

describe('proxy: a request from another site is refused, whatever the path', () => {
  const host = APP_HOST;
  /** A `fetch()`, an `<img>` or a `<script>` on someone else's page. */
  const subresource = { host, 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'empty' };
  /** The owner following a link to the app from somewhere else. */
  const navigation = { host, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };

  it.each([
    '/api/sessions',
    // The rule must not hang on how the path is spelled: Next's router decodes a path before
    // it matches a route, so a rule keyed on the literal prefix `/api/` could be sidestepped.
    '/%61pi/sessions',
    '/api%2Fsessions',
    '/_next/static/chunks/main.js',
    '/_next/image',
    '/review',
    '/',
  ])('answers 403 to a cross-site request for %s', async (path) => {
    const response = proxy(request(path, { ...subresource, 'sec-fetch-site': 'cross-site' }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(CROSS_SITE_REJECTED);
  });

  it('answers 403 to a request from another port on this machine (same-site)', () => {
    const response = proxy(
      request('/api/sessions', { ...subresource, 'sec-fetch-site': 'same-site' })
    );

    expect(response.status).toBe(403);
  });

  it('answers 403 to a cross-site request that says nothing about its mode', () => {
    const response = proxy(request('/', { host, 'sec-fetch-site': 'cross-site' }));

    expect(response.status).toBe(403);
  });

  it.each(['cross-site', 'same-site'])(
    'lets the owner open a page by a link from elsewhere (%s top-level navigation)',
    (site) => {
      // A bookmark manager, a note, another local tool. A page holds no data until it calls the
      // API, and every API route refuses a cross-site request itself (`requireSameOrigin`).
      expect(
        passedThrough(proxy(request('/review', { ...navigation, 'sec-fetch-site': site })))
      ).toBe(true);
    }
  );

  it('answers 403 to a cross-site page that loads the app in a frame', () => {
    const response = proxy(
      request('/', { ...navigation, 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'cross-site' })
    );

    expect(response.status).toBe(403);
  });

  it('answers 403 to a cross-site form that posts to a page path', () => {
    const response = proxy(request('/', { ...navigation, 'sec-fetch-site': 'cross-site' }, 'POST'));

    expect(response.status).toBe(403);
  });

  it.each(['same-origin', 'none'])('lets the app itself through (sec-fetch-site: %s)', (site) => {
    expect(
      passedThrough(proxy(request('/api/sessions', { ...subresource, 'sec-fetch-site': site })))
    ).toBe(true);
  });

  it('lets a client that sends no fetch metadata through (curl, the launcher probe)', () => {
    expect(passedThrough(proxy(request('/api/credentials/status', { host })))).toBe(true);
  });
});

describe('proxy: it runs on every request', () => {
  it('exports no `config`, so no `matcher` can take a path out of its reach', async () => {
    // Next reads a `config.matcher` export and skips the proxy for every path it leaves
    // out. An unmatched path would be an unguarded path.
    expect(Object.keys(await import('./proxy'))).toEqual(['proxy']);
  });
});

import { describe, expect, it } from '@jest/globals';
import { APP_URL_ENV, DEFAULT_APP_URL, resolveAppUrl } from './app-url.js';

describe('resolveAppUrl', () => {
  it("uses the app's own address when unset or blank", () => {
    expect(DEFAULT_APP_URL).toBe('http://127.0.0.1:3141');
    expect(resolveAppUrl(undefined)).toBe(DEFAULT_APP_URL);
    expect(resolveAppUrl('')).toBe(DEFAULT_APP_URL);
    expect(resolveAppUrl('   ')).toBe(DEFAULT_APP_URL);
  });

  it('accepts 127.0.0.1 and localhost with an explicit port, normalised without a path', () => {
    expect(resolveAppUrl('http://127.0.0.1:3951')).toBe('http://127.0.0.1:3951');
    expect(resolveAppUrl(' http://localhost:3141/ ')).toBe('http://localhost:3141');
  });

  // The same table as src/sync/ynab-base-url.test.ts: this validator mirrors that one.
  it.each([
    ['another host', 'http://example.com:3141'],
    ['the real YNAB API', 'https://api.ynab.com'],
    ['a look-alike host', 'http://127.0.0.1.evil.example:80'],
    ['credentials that hide the host', 'http://evil.example@127.0.0.1:1'],
    ['credentials with a password', 'http://user:pw@127.0.0.1:1'],
    ['IPv6 loopback', 'http://[::1]:1'],
    ['a LAN address', 'http://192.168.1.20:3141'],
    ['no port', 'http://127.0.0.1'],
    ['a default port written out', 'http://127.0.0.1:80'],
    ['https', 'https://127.0.0.1:1'],
    ['a scheme-relative URL', '//127.0.0.1:1'],
    ['a non-URL string', 'not a url'],
    ['a path', 'http://127.0.0.1:1/api'],
    ['a query', 'http://127.0.0.1:1/?a=b'],
    ['a fragment', 'http://127.0.0.1:1/#x'],
  ])('rejects %s without echoing the value', (_label, value) => {
    let message = '';
    try {
      resolveAppUrl(value);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(APP_URL_ENV);
    expect(message).not.toContain(value);
    expect(message).not.toContain('evil');
  });
});

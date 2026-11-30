import { describe, expect, it } from '@jest/globals';
import { resolveYnabBaseUrl, YNAB_BASE_URL_ENV } from './ynab-base-url.js';

describe('resolveYnabBaseUrl', () => {
  it('uses the default (undefined) when unset or blank', () => {
    expect(resolveYnabBaseUrl(undefined)).toBeUndefined();
    expect(resolveYnabBaseUrl('')).toBeUndefined();
    expect(resolveYnabBaseUrl('   ')).toBeUndefined();
  });

  it('accepts 127.0.0.1 and localhost with an explicit port, normalised to a /v1 base', () => {
    expect(resolveYnabBaseUrl('http://127.0.0.1:8123')).toBe('http://127.0.0.1:8123/v1');
    expect(resolveYnabBaseUrl('http://localhost:9')).toBe('http://localhost:9/v1');
    expect(resolveYnabBaseUrl(' http://127.0.0.1:8123/ ')).toBe('http://127.0.0.1:8123/v1');
    expect(resolveYnabBaseUrl('http://127.0.0.1:8123/v1')).toBe('http://127.0.0.1:8123/v1');
    expect(resolveYnabBaseUrl('http://127.0.0.1:8123/v1/')).toBe('http://127.0.0.1:8123/v1');
  });

  it.each([
    ['the real API', 'https://api.ynab.com'],
    ['the real API with its path', 'https://api.ynab.com/v1'],
    ['a look-alike host', 'http://127.0.0.1.evil.example:80'],
    ['credentials that hide the host', 'http://evil.example@127.0.0.1:1'],
    ['credentials with a password', 'http://user:pw@127.0.0.1:1'],
    ['IPv6 loopback', 'http://[::1]:1'],
    ['no port', 'http://127.0.0.1'],
    ['a default port written out', 'http://127.0.0.1:80'],
    ['https', 'https://127.0.0.1:1'],
    ['a scheme-relative URL', '//127.0.0.1:1'],
    ['a non-URL string', 'not a url'],
    ['another path', 'http://127.0.0.1:1/other'],
    ['a query', 'http://127.0.0.1:1/?a=b'],
    ['a fragment', 'http://127.0.0.1:1/#x'],
  ])('rejects %s without echoing the value', (_label, value) => {
    expect(() => resolveYnabBaseUrl(value)).toThrow(YNAB_BASE_URL_ENV);
    let message = '';
    try {
      resolveYnabBaseUrl(value);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).not.toContain(value);
    expect(message).not.toContain('evil');
  });
});

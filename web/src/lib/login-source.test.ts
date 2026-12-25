// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { LoadedLogin } from './credentials';

const mocks = vi.hoisted(() => ({ logins: null as LoadedLogin[] | null }));
vi.mock('./credentials', () => ({ getLoadedLogins: () => mocks.logins }));
vi.mock('./accounts-config', () => ({
  getConfigDir: () => {
    throw new Error('no file is read for a login that came from none');
  },
}));

import { sameLogin, unchangedLogin } from './login-source';

const DEMO: LoadedLogin = { itemName: 'Demo-OneZero', provider: 'oneZero' };

describe('unchangedLogin', () => {
  it('a demo login was read from nowhere, so it never counts as changed', async () => {
    mocks.logins = [DEMO];
    expect(await unchangedLogin('Demo-OneZero')).toBe(DEMO);
  });

  it('is null for a login that is not loaded', async () => {
    mocks.logins = [DEMO];
    expect(await unchangedLogin('OneZero')).toBeNull();
    mocks.logins = null;
    expect(await unchangedLogin('Demo-OneZero')).toBeNull();
  });
});

describe('sameLogin', () => {
  const read: LoadedLogin = { ...DEMO, refs: { email: 'op://V/A/email', password: 'op://V/A/pw' } };

  it.each([
    ['the same references', read, { ...read, refs: { ...read.refs } }, true],
    ['no references on either', DEMO, { ...DEMO }, true],
    ['references on one side only', read, DEMO, false],
    ['another item', read, { ...read, refs: { ...read.refs, email: 'op://V/B/email' } }, false],
    ['a field fewer', read, { ...read, refs: { email: 'op://V/A/email' } }, false],
    ['another name', read, { ...read, itemName: 'X' }, false],
    ['another provider', read, { ...read, provider: 'max' }, false],
  ])('%s', (_what, a, b, same) => {
    expect(sameLogin(a, b)).toBe(same);
    expect(sameLogin(b, a)).toBe(same);
  });
});

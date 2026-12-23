import { describe, it, expect } from '@jest/globals';
import { loginFieldRef } from './login-source.js';

describe('loginFieldRef', () => {
  it('with no source: the item is the login name, in the default vault, with the standard field', () => {
    expect(loginFieldRef('Isracard-Alex', 'id', undefined, 'App')).toBe(
      'op://App/Isracard-Alex/id'
    );
  });

  it('a source moves the vault, the item and the field', () => {
    const source = { vault: 'v1', item: 'i1', fields: { id: 'username' } };
    expect(loginFieldRef('Isracard-Alex', 'id', source, 'App')).toBe('op://v1/i1/username');
  });

  it('a part the source leaves out keeps its default', () => {
    const source = { item: 'i1', fields: { id: 'username' } };
    expect(loginFieldRef('Isracard-Alex', 'password', source, 'App')).toBe('op://App/i1/password');
    expect(loginFieldRef('Isracard-Alex', 'password', { vault: 'Alex' }, 'App')).toBe(
      'op://Alex/Isracard-Alex/password'
    );
  });

  it('the login name is only a key once the source names the item', () => {
    expect(loginFieldRef('Alex & Sam', 'id', { item: 'i1' }, 'App')).toBe('op://App/i1/id');
  });

  it.each([
    ['vault', { vault: 'A&B' }, /Invalid 1Password vault name/],
    ['item', { item: 'a/b' }, /Invalid 1Password item name/],
    ['field', { fields: { id: 'user name' } }, /Invalid 1Password field name/],
  ])('refuses an unsafe %s without echoing it', (_label, source, expected) => {
    expect(() => loginFieldRef('X', 'id', source, 'App')).toThrow(expected);
    expect(() => loginFieldRef('X', 'id', source, 'App')).not.toThrow(/A&B|a\/b|user name/);
  });
});

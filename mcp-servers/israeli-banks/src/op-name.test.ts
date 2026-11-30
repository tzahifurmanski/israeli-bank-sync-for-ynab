import { describe, it, expect } from '@jest/globals';
import { OP_NAME_PATTERN, assertSafeOpName } from './op-name.js';

describe('assertSafeOpName', () => {
  it.each([
    'Isracard',
    'Isracard-Sam',
    'YNAB-Automation',
    'ישראכרט - סאם (S)',
    'Max 7101',
    'item.with.dots_and_underscores',
    'a'.repeat(128),
  ])('accepts %s', (name) => {
    expect(() => assertSafeOpName('item', name)).not.toThrow();
    expect(OP_NAME_PATTERN.test(name)).toBe(true);
  });

  it.each([
    ['shell metachars', 'x"; touch /tmp/pwned; #'],
    ['backticks', 'Isra`whoami`card'],
    ['subshell', '$(id)'],
    ['slash (would split the op:// ref)', 'Isracard/extra'],
    ['newline', 'Isra\ncard'],
    ['leading dash (argv flag)', '-Isracard'],
    ['path traversal', '../Isracard'],
    ['empty', ''],
    ['too long', 'a'.repeat(129)],
  ])('rejects %s', (_label, name) => {
    expect(() => assertSafeOpName('item', name)).toThrow(/Invalid 1Password item name/);
    expect(() => assertSafeOpName('vault', name)).toThrow(/Invalid 1Password vault name/);
  });

  it('never echoes the rejected value in the error message', () => {
    const evil = 'x"; echo pwned-marker; #';
    let message = '';
    try {
      assertSafeOpName('item', evil);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/Invalid 1Password item name/);
    expect(message).not.toContain('pwned-marker');
  });
});

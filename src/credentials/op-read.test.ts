import { readOpField, opFieldRef } from './op-read.js';
import { fakeExec } from './test-support/fake-exec.js';

describe('opFieldRef', () => {
  it('builds op://<vault>/<item>/<field>', () => {
    expect(opFieldRef({ vault: 'YNAB-Automation', item: 'OneZero', field: 'email' })).toBe(
      'op://YNAB-Automation/OneZero/email'
    );
  });
});

describe('readOpField', () => {
  it('issues `op read` with an argv op:// ref and trims the value', () => {
    const { exec, calls } = fakeExec(['e@x.com\n']);
    expect(readOpField({ vault: 'YNAB-Automation', item: 'OneZero', field: 'email' }, exec)).toBe(
      'e@x.com'
    );
    expect(calls).toEqual([{ cmd: 'op', args: ['read', 'op://YNAB-Automation/OneZero/email'] }]);
  });

  it.each([
    ['vault', { vault: 'V"; echo x; "', item: 'OneZero', field: 'email' }],
    ['item', { vault: 'V', item: 'One/Zero', field: 'email' }],
    ['field', { vault: 'V', item: 'OneZero', field: 'em ail' }],
    ['field (leading dash)', { vault: 'V', item: 'OneZero', field: '-x' }],
  ])('rejects a metacharacter %s before exec', (_k, ref) => {
    const { exec, calls } = fakeExec([]);
    expect(() => readOpField(ref, exec)).toThrow(/Invalid 1Password/);
    expect(calls).toHaveLength(0);
  });

  it('rethrows an op failure as a message-only error (no stdout/stderr buffers)', () => {
    const { exec } = fakeExec([
      Object.assign(new Error('op: not signed in'), { stdout: 'secret-ish' }),
    ]);
    let caught: unknown;
    try {
      readOpField({ vault: 'V', item: 'I', field: 'f' }, exec);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('op: not signed in');
    expect(caught).not.toHaveProperty('stdout');
  });
});

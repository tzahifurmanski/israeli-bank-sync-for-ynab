import { describe, it, expect } from '@jest/globals';
import { injectRefs } from './op-inject.js';
import { fakeInject } from './test-support/fake-inject.js';

describe('injectRefs', () => {
  it('reads every reference in one call, with the references on standard input only', () => {
    const { exec, calls } = fakeInject({ 'op://V/A/x': '1', 'op://V/A/y': '2', 'op://W/B/x': '3' });

    expect(injectRefs(['op://W/B/x', 'op://V/A/x', 'op://V/A/y'], exec)).toEqual(['3', '1', '2']);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['inject', '--in-file', '/dev/stdin']);
    expect(calls[0]?.input).toContain('{{ op://W/B/x }}');
  });

  it.each([
    ['quotes', `a"b'c`],
    ['template braces', '{{ x }}'],
    ['something like a reference', 'op://a/b/c'],
    ['a backslash and a dollar', 'back\\slash$&$1'],
    ['a line break', 'two\nlines'],
    ['line breaks at both ends', '\nx\n'],
    ['nothing', ''],
  ])('a value with %s comes back exactly', (_label, value) => {
    const { exec } = fakeInject({ 'op://V/A/x': value, 'op://V/A/y': 'next' });
    expect(injectRefs(['op://V/A/x', 'op://V/A/y'], exec)).toEqual([value, 'next']);
  });

  it('keeps more than ten values apart', () => {
    const refs = Array.from({ length: 12 }, (_, i) => `op://V/A/f${i}`);
    const { exec } = fakeInject(Object.fromEntries(refs.map((ref, i) => [ref, `value-${i}`])));
    expect(injectRefs(refs, exec)).toEqual(refs.map((_, i) => `value-${i}`));
  });

  it('uses a new marker for every call, so no value can hold it', () => {
    const { exec, calls } = fakeInject({ 'op://V/A/x': '1' });
    injectRefs(['op://V/A/x'], exec);
    injectRefs(['op://V/A/x'], exec);
    expect(calls[0]?.input).not.toBe(calls[1]?.input);
  });

  it.each([
    ['cut short', (out: string) => out.slice(0, -10)],
    ['with another first line', (out: string) => `notice\n${out}`],
    ['empty', () => ''],
  ])('output %s is refused without quoting it', (_label, damage) => {
    const { exec } = fakeInject({ 'op://V/A/x': 'secret-value' });
    const damaged = (cmd: string, args: string[], input?: string) => damage(exec(cmd, args, input));
    expect(() => injectRefs(['op://V/A/x'], damaged)).toThrow(/1Password's answer/);
    expect(() => injectRefs(['op://V/A/x'], damaged)).not.toThrow(/secret-value/);
  });

  it('runs nothing for no references', () => {
    const { exec, calls } = fakeInject({});
    expect(injectRefs([], exec)).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

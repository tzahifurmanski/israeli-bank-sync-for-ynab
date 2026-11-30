import { parseArgs } from './args.js';

describe('parseArgs', () => {
  it('returns run with forceBuild false for no flags', () => {
    expect(parseArgs([])).toEqual({ kind: 'run', args: { forceBuild: false } });
  });

  it('returns run with forceBuild true for --build', () => {
    expect(parseArgs(['--build'])).toEqual({ kind: 'run', args: { forceBuild: true } });
  });

  it('returns help for --help', () => {
    expect(parseArgs(['--help'])).toEqual({ kind: 'help' });
  });

  it('returns help for -h', () => {
    expect(parseArgs(['-h'])).toEqual({ kind: 'help' });
  });

  it('returns help when --build precedes --help (help short-circuits the loop)', () => {
    expect(parseArgs(['--build', '--help'])).toEqual({ kind: 'help' });
  });

  it('returns error naming the flag for an unknown flag', () => {
    expect(parseArgs(['--bogus'])).toEqual({ kind: 'error', flag: '--bogus' });
  });

  it('returns error naming the unknown flag when it follows a recognized one', () => {
    expect(parseArgs(['--build', '--bogus'])).toEqual({ kind: 'error', flag: '--bogus' });
  });
});

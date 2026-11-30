import { describe, expect, it } from '@jest/globals';
import { APP_PORT, DEFAULT_DEMO_PORT, DEMO_USAGE, parseDemoArgs } from './demo-args.js';

describe('parseDemoArgs', () => {
  it('defaults: port unset (3151 or a free one), open the browser, remove the root, no build', () => {
    expect(parseDemoArgs([])).toEqual({
      kind: 'run',
      args: { port: undefined, open: true, keep: false, build: false, rootParent: undefined },
    });
  });

  it('reads every flag', () => {
    expect(
      parseDemoArgs(['--port', '3965', '--no-open', '--keep', '--build', '--root-parent', '/tmp/x'])
    ).toEqual({
      kind: 'run',
      args: { port: 3965, open: false, keep: true, build: true, rootParent: '/tmp/x' },
    });
    expect(parseDemoArgs(['--port=4000'])).toMatchObject({ args: { port: 4000 } });
  });

  it.each([['--help'], ['-h'], ['--keep', '--help']])('shows help for %s', (...argv) => {
    expect(parseDemoArgs(argv)).toEqual({ kind: 'help' });
  });

  it.each([
    [['--port'], '--port needs a number'],
    [['--port', 'abc'], '--port needs a number'],
    [['--port', '80'], 'between 1024 and 65535'],
    [['--port', '70000'], 'between 1024 and 65535'],
    [['--port', String(APP_PORT)], "the app's own port"],
    [['--root-parent'], '--root-parent needs a directory'],
    [['--root-parent', ''], '--root-parent needs a directory'],
    [['--frobnicate'], 'Unknown flag: --frobnicate'],
  ])('refuses %j', (argv, message) => {
    const result = parseDemoArgs(argv);
    expect(result.kind).toBe('error');
    expect(result.kind === 'error' && result.message).toContain(message);
  });

  it('never uses the app’s port by default, and documents both ports', () => {
    expect(DEFAULT_DEMO_PORT).not.toBe(APP_PORT);
    expect(DEMO_USAGE).toContain(String(DEFAULT_DEMO_PORT));
    expect(DEMO_USAGE).toContain(`Never ${APP_PORT}`);
  });
});

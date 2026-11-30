import { describe, expect, it, jest } from '@jest/globals';
import { openBrowser, openerFor } from './open-browser.js';

describe('openBrowser', () => {
  it('runs `open <url>`', () => {
    const run = jest.fn<(cmd: string, args: string[]) => unknown>();
    expect(openBrowser('http://localhost:3151', '[demo]', run, undefined, 'darwin')).toBe(true);
    expect(run).toHaveBeenCalledWith('open', ['http://localhost:3151']);
  });

  it('runs `xdg-open <url>` on Linux', () => {
    const run = jest.fn<(cmd: string, args: string[]) => unknown>();
    expect(openBrowser('http://localhost:3151', '[app]', run, undefined, 'linux')).toBe(true);
    expect(run).toHaveBeenCalledWith('xdg-open', ['http://localhost:3151']);
  });

  it('runs nothing elsewhere and prints the address', () => {
    const run = jest.fn<(cmd: string, args: string[]) => unknown>();
    const lines: string[] = [];
    const ok = openBrowser('http://localhost:3141', '[app]', run, (l) => lines.push(l), 'win32');
    expect(ok).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(lines).toEqual([
      '[app] no browser opener for win32; open it yourself: http://localhost:3141',
    ]);
  });

  it('prints the address when xdg-open is missing on Linux', () => {
    const lines: string[] = [];
    const ok = openBrowser(
      'http://localhost:3141',
      '[app]',
      () => {
        throw new Error('spawnSync xdg-open ENOENT');
      },
      (l) => lines.push(l),
      'linux'
    );
    expect(ok).toBe(false);
    expect(lines[1]).toBe('[app] open it yourself: http://localhost:3141');
  });

  it('maps platforms to openers', () => {
    expect([openerFor('darwin'), openerFor('linux'), openerFor('win32')]).toEqual([
      'open',
      'xdg-open',
      null,
    ]);
  });

  it('prints the address when it cannot open a browser', () => {
    const lines: string[] = [];
    const ok = openBrowser(
      'http://localhost:3151',
      '[demo]',
      () => {
        throw new Error('spawn open ENOENT');
      },
      (line) => lines.push(line),
      'darwin'
    );
    expect(ok).toBe(false);
    expect(lines).toEqual([
      '[demo] could not open the browser automatically: Error: spawn open ENOENT',
      '[demo] open it yourself: http://localhost:3151',
    ]);
  });

  it('prints to stderr by default', () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      openBrowser(
        'u',
        '[app]',
        () => {
          throw new Error('x');
        },
        undefined,
        'darwin'
      );
      expect(error).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
    }
  });
});

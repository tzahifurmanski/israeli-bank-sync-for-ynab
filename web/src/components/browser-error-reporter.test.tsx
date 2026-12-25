// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { __resetBrowserErrorsForTests } from '@/lib/browser-errors';
import { BrowserErrorReporter } from './browser-error-reporter';

let sent: { kind: string; name: string }[];

beforeEach(() => {
  sent = [];
  __resetBrowserErrorsForTests();
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string) as (typeof sent)[number]);
    return Promise.resolve(new Response(null, { status: 204 }));
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const throwInPage = (error: unknown): boolean =>
  window.dispatchEvent(new ErrorEvent('error', { error, message: 'x', cancelable: true }));

function rejectInPage(reason: unknown): void {
  window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }));
}

/** An error of this app: no stack, so nothing says it is another program's. */
function own(Class: new () => Error): Error {
  return Object.assign(new Class(), { stack: undefined });
}

describe('BrowserErrorReporter', () => {
  it('reports an uncaught error and an unhandled rejection', () => {
    render(<BrowserErrorReporter />);
    throwInPage(own(TypeError));
    rejectInPage(own(RangeError));
    expect(sent.map(({ kind, name }) => [kind, name])).toEqual([
      ['uncaught', 'TypeError'],
      ['rejection', 'RangeError'],
    ]);
  });

  it('reports the same error once, and stops at ten different ones', () => {
    render(<BrowserErrorReporter />);
    for (let i = 0; i < 3; i++) throwInPage(own(TypeError));
    expect(sent).toHaveLength(1);
    for (let i = 0; i < 26; i++) {
      const error = own(Error);
      error.name = `${String.fromCharCode(65 + i)}xError`;
      throwInPage(error);
    }
    expect(sent).toHaveLength(10);
  });

  it('leaves a notice that carries no error, and listens no more once unmounted', () => {
    const { unmount } = render(<BrowserErrorReporter />);
    throwInPage(null);
    unmount();
    // Vitest fails a run on a window error that no listener takes: this one takes it.
    const taken = vi.fn();
    window.addEventListener('error', taken);
    throwInPage(own(TypeError));
    window.removeEventListener('error', taken);
    expect(taken).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
  });

  it('never rejects, so a report that fails is not reported in turn', async () => {
    const calls = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    vi.stubGlobal('fetch', calls);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    render(<BrowserErrorReporter />);
    throwInPage(own(TypeError));
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off('unhandledRejection', unhandled);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

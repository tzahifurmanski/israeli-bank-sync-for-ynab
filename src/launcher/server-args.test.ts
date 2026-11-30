import { nextStartArgs } from './server-args.js';

describe('nextStartArgs', () => {
  // Without `-H`, `next start` listens on every interface (0.0.0.0). The address is spelled out
  // here on purpose: it must be an IPv4 loopback ADDRESS, not a name that could resolve elsewhere.
  it.each([3141, 4000])('binds port %i to the loopback interface only', (port) => {
    expect(nextStartArgs(port)).toEqual(['start', '-p', String(port), '-H', '127.0.0.1']);
  });
});

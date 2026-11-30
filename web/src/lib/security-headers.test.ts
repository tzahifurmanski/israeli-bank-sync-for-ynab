// @vitest-environment node
import { describe, it, expect } from 'vitest';
import nextConfig from '../../next.config';

/** The settings in `web/next.config.ts` that close a door. Each one's reason is beside it there. */
describe('server hardening (web/next.config.ts)', () => {
  it('sends the framing, sniffing and referrer headers on every path, and no-store on the API', async () => {
    expect(await nextConfig.headers?.()).toEqual([
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
        ],
      },
      {
        source: '/api/:path*',
        headers: [{ key: 'Cache-Control', value: 'no-store' }],
      },
    ]);
  });

  it('keeps API responses (bank rows, review sessions) out of the browser cache', async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    const api = rules.find((rule) => rule.source === '/api/:path*');

    expect(api?.headers).toContainEqual({ key: 'Cache-Control', value: 'no-store' });
  });

  it('does not advertise the framework', () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  it('switches the image optimizer off, so /_next/image cannot relay a request to a route', () => {
    // With the optimizer on, `/_next/image?url=/api/…` makes Next call that route itself, with
    // the caller's method and no headers. `unoptimized` turns the endpoint into a 404.
    expect(nextConfig.images?.unoptimized).toBe(true);
  });

  it('makes `next dev` block cross-origin requests to its own dev endpoints', () => {
    // Unset, Next only warns. An empty list means "block, and allow nobody extra": localhost and
    // the bound address are always allowed.
    expect(nextConfig.allowedDevOrigins).toEqual([]);
  });
});

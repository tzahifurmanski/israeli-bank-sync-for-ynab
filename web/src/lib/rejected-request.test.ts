// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '../proxy';
import { requireSameOrigin } from './origin-guard';
import { logCapture } from './test-support/log-capture';
import { routeRequest } from './test-support/route-request';

const log = logCapture();
beforeEach(() => log.start());
afterEach(() => log.stop());

const FOREIGN = { host: 'evil.example:3141' };
const CROSS_SITE = { 'sec-fetch-site': 'cross-site' };

const viaProxy = (headers: Record<string, string>, method = 'GET') =>
  proxy(new NextRequest(routeRequest('/api/sessions?q=evil-query', { headers, method })));
const viaRoute = (headers: Record<string, string>) =>
  requireSameOrigin(routeRequest('/api/sessions?q=evil-query', { headers }));

it.each([
  ['the proxy, by host', () => viaProxy(FOREIGN), { by: 'proxy', reason: 'host' }],
  ['the proxy, by site', () => viaProxy(CROSS_SITE), { by: 'proxy', reason: 'another-site' }],
  ['the guard, by host', () => viaRoute(FOREIGN), { by: 'route', reason: 'host' }],
  ['the guard, by site', () => viaRoute(CROSS_SITE), { by: 'route', reason: 'another-site' }],
  [
    'the guard, by origin',
    () => viaRoute({ origin: 'http://evil.example' }),
    { by: 'route', reason: 'another-origin' },
  ],
])('a refusal by %s is recorded with nothing the caller chose', async (_name, refuse, attrs) => {
  expect(refuse()?.status).toBe(403);
  const records = await log.records();
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    level: 'warn',
    event: 'request.rejected',
    error: { code: 'REQUEST_FORBIDDEN' },
    attrs: { ...attrs, method: 'GET' },
  });
  expect(await log.text()).not.toContain('evil');
  expect(console.warn).not.toHaveBeenCalled(); // another site must not fill the terminal
});

it('a request let through leaves no record', async () => {
  expect(viaRoute({})).toBeNull();
  viaProxy({});
  expect(await log.records()).toEqual([]);
});

it('a flood is counted, not written, and an invented method is not kept', async () => {
  for (let i = 0; i < 300; i++) viaProxy(FOREIGN, `EVIL${i}`);
  const records = await log.records();
  expect(records.length).toBeLessThan(10);
  expect(records[0]?.attrs?.method).toBe('other');
});

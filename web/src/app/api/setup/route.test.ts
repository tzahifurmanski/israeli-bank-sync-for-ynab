import { afterEach, expect, it, vi } from 'vitest';
import { routeRequest } from '@/lib/test-support/route-request';
import * as doctor from '../../../../../src/launcher/doctor-deps';
import { runDoctor } from '../../../../../src/launcher/doctor';
import { GET } from './route';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('returns the CLI checks by default and lists items only for the explicit header', async () => {
  vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '0');
  const exec = vi.fn(() => '[]');
  const deps: doctor.DoctorDeps = {
    ...doctor.nodeDoctorDeps(process.cwd()),
    demo: false,
    exec,
    appVault: () => 'PrivateVault',
    credentialPlan: async () => ({
      logins: [],
      ynabTokenRef: 'op://PrivateVault/PrivateItem/password',
      tokenItemRef: null,
    }),
    probe: async () => ({ reachable: false, failure: 'refused', detail: 'ECONNREFUSED' }),
    launchChrome: vi.fn(async () => undefined),
    readConfig: async () => ({ status: 'missing' }),
    newestSourceMtimeMs: () => 0,
    readInstall: () => ({ lockfile: { kind: 'unknown' }, unpatched: [] }),
  };
  vi.spyOn(doctor, 'nodeDoctorDeps').mockReturnValue(deps);
  const response = await GET(routeRequest('/api/setup?op=1'));
  const expected = await runDoctor(doctor.doctorChecks(deps, { skipOp: true }), vi.fn());
  expect(await response.json()).toEqual({ results: expected.results });
  expect(response.headers.has('x-trace-id')).toBe(true);
  expect(exec).not.toHaveBeenCalled();
  vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '1');
  const headers = { 'X-Check-1Password': '1' };
  await GET(routeRequest('/api/setup', { headers }));
  expect(exec).not.toHaveBeenCalled();
  vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '0');
  const clicked = await GET(routeRequest('/api/setup', { headers }));
  expect(exec).toHaveBeenCalledTimes(1);
  expect(clicked.headers.get('cache-control')).toContain('no-store');
  const body = await clicked.json();
  expect(body).toEqual({
    results: [expect.objectContaining({ name: '1Password', status: 'problem' })],
  });
  expect(JSON.stringify(body)).not.toContain('Private');
  exec.mockReturnValue('[{"id":"item","title":"PrivateItem"}]');
  const found = await GET(routeRequest('/api/setup', { headers }));
  expect(await found.json()).toEqual({
    results: [
      { name: '1Password', status: 'ok', detail: 'The 1Password CLI found the required items.' },
    ],
  });
  expect(deps.launchChrome).toHaveBeenCalledTimes(2);
});

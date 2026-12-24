import { afterEach, expect, it, vi } from 'vitest';
import { __resetSetupChromeForTests } from '@/lib/setup-chrome';
import { routeRequest } from '@/lib/test-support/route-request';
import * as doctor from '../../../../../src/launcher/doctor-deps';
import { runDoctor } from '../../../../../src/launcher/doctor';
import { GET } from './route';

afterEach(() => {
  __resetSetupChromeForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('returns the CLI checks by default and checks login fields only for the explicit header', async () => {
  vi.stubEnv('YNAB_SYNC_FAKE_CREDENTIALS', '0');
  const exec = vi.fn(() => '[]');
  const deps: doctor.DoctorDeps = {
    ...doctor.nodeDoctorDeps(process.cwd()),
    // npm runs Vitest in web/, whose manifest and install differ from the CLI's checkout.
    nodeVersion: 'v22.0.0',
    nodeRequirement: () => ({ engines: '>=22.0.0', nvmrc: '26' }),
    installed: () => true,
    buildIdMtimeMs: () => null,
    demo: false,
    exec,
    appVault: () => 'PrivateVault',
    credentialPlan: async () => ({
      logins: [
        {
          itemName: 'PrivateLogin',
          provider: 'max',
          refs: { password: 'op://PrivateVault/PrivateItem/PrivateField' },
        },
      ],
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
  const [response] = await Promise.all([
    GET(routeRequest('/api/setup?op=1')),
    GET(routeRequest('/api/setup')),
  ]);
  // Two screens that load together start one Chrome.
  expect(deps.launchChrome).toHaveBeenCalledTimes(1);
  const expected = await runDoctor(doctor.doctorChecks(deps, { skipOp: true }), vi.fn());
  const report = await response.json();
  expect(report).toEqual({ results: expected.results });
  expect(report.results).toContainEqual({
    name: 'Node.js',
    status: 'ok',
    detail: 'Node 22.0.0, and package.json engines asks for >=22.0.0.',
  });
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
  const listing = '[{"id":"item","title":"PrivateItem"}]';
  exec
    .mockReturnValueOnce(listing)
    .mockReturnValueOnce('{"fields":[{"id":"password","value":"PrivateValue"}]}');
  const missingField = await GET(routeRequest('/api/setup', { headers }));
  expect(await missingField.json()).toEqual(body);
  exec
    .mockReturnValueOnce(listing)
    .mockReturnValueOnce('{"fields":[{"label":"PrivateField","value":"PrivateValue"}]}');
  const found = await GET(routeRequest('/api/setup', { headers }));
  expect(await found.json()).toEqual({
    results: [
      {
        name: '1Password',
        status: 'ok',
        detail: 'The 1Password CLI verified the required items and login fields.',
      },
    ],
  });
  expect(deps.launchChrome).toHaveBeenCalledTimes(2);
});

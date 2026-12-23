// @vitest-environment node
/**
 * Demo mode's boot step (DECISIONS #129): a no-op when the switch is off; when it is on, the
 * network guard goes in first, then the root and the stand-in address are checked, and any
 * failure throws (the boot hook then stops the server).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  install: vi.fn(() => Promise.resolve({ report: () => ({ allowed: [], refused: [] }) })),
  root: vi.fn(() => '/tmp/ynab-sync-demo-x'),
  marker: vi.fn(() => ({ ynabBaseUrl: 'http://127.0.0.1:4100' })),
  atExit: vi.fn(),
}));

vi.mock('@sync/log-file', () => ({ logEventAtExit: mocks.atExit }));

vi.mock('@sync/demo-net-guard', () => ({ installDemoNetGuardInProcess: mocks.install }));
vi.mock('./project-root', () => ({ getProjectRoot: mocks.root }));
vi.mock('@sync/demo-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sync/demo-mode')>()),
  readDemoMarker: mocks.marker,
}));

import { bootDemoMode } from './demo-boot';

beforeEach(() => {
  mocks.install.mockClear();
  mocks.root.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('bootDemoMode', () => {
  it('does nothing at all when demo mode is off', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO_YNAB_URL', 'http://127.0.0.1:4100');
    expect(await bootDemoMode()).toBe(false);
    expect(mocks.install).not.toHaveBeenCalled();
    expect(mocks.root).not.toHaveBeenCalled();
  });

  it('installs the guard, checks the root and the stand-in, and names the build sentinel', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    vi.stubEnv('YNAB_SYNC_DEMO_YNAB_URL', 'http://127.0.0.1:4100');
    const line = await bootDemoMode();
    expect(mocks.install).toHaveBeenCalledWith('server', {
      report: expect.any(Function) as unknown,
    });
    expect(mocks.install.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.root.mock.invocationCallOrder[0] ?? 0
    );
    expect(line).toContain('ynab-sync-demo-mode:supported:v1');
    expect(line).toContain('/tmp/ynab-sync-demo-x');
  });

  it("sends the server's guard report through the log writer's exit path, as an event of its own", async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    vi.stubEnv('YNAB_SYNC_DEMO_YNAB_URL', 'http://127.0.0.1:4100');
    await bootDemoMode();
    const options = (mocks.install.mock.calls[0] as unknown[] | undefined)?.[1] as
      { report: (line: string, refused: number) => void } | undefined;
    options?.report('[demo-net-guard] server: 0 refused', 0);
    options?.report('[demo-net-guard] server: 1 refused: x', 1);
    expect(mocks.atExit.mock.calls).toEqual([
      ['demo.network_report', { msg: '[demo-net-guard] server: 0 refused' }],
      [
        'demo.network_refused',
        {
          msg: '[demo-net-guard] server: 1 refused: x',
          code: 'DEMO_NETWORK_REFUSED',
          attrs: { count: 1 },
        },
      ],
    ]);
  });

  it("refuses a OneZero certificate file other than the demo root's own", async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    vi.stubEnv('YNAB_SYNC_DEMO_YNAB_URL', 'http://127.0.0.1:4100');
    vi.stubEnv('YNAB_SYNC_ONEZERO_CLIENT_PEM', '/Users/someone/secure/onezero.pem');
    await expect(bootDemoMode()).rejects.toThrow('uses only its own OneZero certificate file');
    vi.stubEnv('YNAB_SYNC_ONEZERO_CLIENT_PEM', '/tmp/ynab-sync-demo-x/config/onezero-client.pem');
    await expect(bootDemoMode()).resolves.toContain('ynab-sync-demo-mode');
  });

  it('throws when the stand-in address is missing or not the recorded one', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    await expect(bootDemoMode()).rejects.toThrow('never falls back to the real YNAB API');
    vi.stubEnv('YNAB_SYNC_DEMO_YNAB_URL', 'http://127.0.0.1:4999');
    await expect(bootDemoMode()).rejects.toThrow('is not the stand-in');
  });
});

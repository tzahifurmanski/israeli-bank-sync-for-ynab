import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialsNotLoadedError } from '@credentials/types';

const mocks = vi.hoisted(() => ({
  getYnabToken: vi.fn(),
  ctorSpy: vi.fn(),
}));

vi.mock('./credentials', () => ({
  getYnabToken: mocks.getYnabToken,
}));

// Demo mode (DECISIONS #129) reads the launcher's marker from the project root.
const demoRoot = vi.hoisted(() => ({ dir: '' }));
vi.mock('./project-root', () => ({ getProjectRoot: () => demoRoot.dir }));

// A minimal fake standing in for the real `@ynab-client` YnabClient — records every
// construction so tests can assert the singleton is/isn't rebuilt.
vi.mock('@ynab-client', () => ({
  YnabClient: class {
    config: unknown;
    constructor(config: unknown) {
      this.config = config;
      mocks.ctorSpy(config);
    }
  },
}));

// `./ynab` keeps its singleton (`client`/`clientToken`) at module scope, so each test resets
// the module registry + re-imports it fresh — isolating tests from each other rather than
// relying on execution order to carry state between them.
beforeEach(() => {
  vi.resetModules();
  mocks.getYnabToken.mockReset();
  mocks.ctorSpy.mockReset();
});

describe('getYnabClient', () => {
  it('throws CredentialsNotLoadedError before credentials are loaded', async () => {
    mocks.getYnabToken.mockImplementation(() => {
      throw new CredentialsNotLoadedError();
    });
    const { getYnabClient } = await import('./ynab');

    expect(() => getYnabClient()).toThrow(CredentialsNotLoadedError);
    expect(mocks.ctorSpy).not.toHaveBeenCalled();
  });

  it('builds a client with the loaded token, reusing the singleton on repeat calls', async () => {
    mocks.getYnabToken.mockReturnValue('TOKEN_A');
    const { getYnabClient } = await import('./ynab');

    const client = getYnabClient();

    expect(mocks.ctorSpy).toHaveBeenCalledTimes(1);
    expect(mocks.ctorSpy).toHaveBeenCalledWith({ accessToken: 'TOKEN_A' });
    // Calling again with the same token reuses the singleton — no second construction.
    const again = getYnabClient();
    expect(again).toBe(client);
    expect(mocks.ctorSpy).toHaveBeenCalledTimes(1);
  });

  it('rebuilds when the token changes', async () => {
    mocks.getYnabToken.mockReturnValue('TOKEN_A');
    const { getYnabClient } = await import('./ynab');
    const client = getYnabClient();
    expect(mocks.ctorSpy).toHaveBeenCalledTimes(1);

    mocks.getYnabToken.mockReturnValue('TOKEN_B');
    const rebuilt = getYnabClient();

    expect(rebuilt).not.toBe(client);
    expect(mocks.ctorSpy).toHaveBeenCalledTimes(2);
    expect(mocks.ctorSpy).toHaveBeenLastCalledWith({ accessToken: 'TOKEN_B' });
    expect((rebuilt as unknown as { config: unknown }).config).toEqual({
      accessToken: 'TOKEN_B',
    });
  });
});

describe('getYnabClient in demo mode (DECISIONS #129)', () => {
  const TOKEN = 'ynab-sync-demo-token-not-a-real-secret';

  beforeEach(() => {
    demoRoot.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ynab-demo-client-'));
    fs.writeFileSync(
      path.join(demoRoot.dir, '.ynab-sync-demo-root.json'),
      JSON.stringify({
        kind: 'ynab-sync-demo-root',
        version: 1,
        accountsSha256: 'a'.repeat(64),
        ynabBaseUrl: 'http://127.0.0.1:4100',
      })
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(demoRoot.dir, { recursive: true, force: true });
  });

  it("targets the launcher's stand-in with the demo token", async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    vi.stubEnv('YNAB_SYNC_DEMO_YNAB_URL', 'http://127.0.0.1:4100');
    mocks.getYnabToken.mockReturnValue(TOKEN);
    const { getYnabClient } = await import('./ynab');

    getYnabClient();

    expect(mocks.ctorSpy).toHaveBeenCalledWith({
      accessToken: TOKEN,
      baseUrl: 'http://127.0.0.1:4100/v1',
    });
  });

  it('refuses, before building a client, any token but the demo one', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    vi.stubEnv('YNAB_SYNC_DEMO_YNAB_URL', 'http://127.0.0.1:4100');
    mocks.getYnabToken.mockReturnValue('REAL_TOKEN');
    const { getYnabClient } = await import('./ynab');

    expect(() => getYnabClient()).toThrow('refusing any other token');
    expect(mocks.ctorSpy).not.toHaveBeenCalled();
  });

  it('refuses a stand-in address other than the one the launcher recorded', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO', '1');
    vi.stubEnv('YNAB_SYNC_DEMO_YNAB_URL', 'http://127.0.0.1:4200');
    mocks.getYnabToken.mockReturnValue(TOKEN);
    const { getYnabClient } = await import('./ynab');

    expect(() => getYnabClient()).toThrow('is not the stand-in the demo launcher started');
  });

  it('ignores the stand-in address while the switch is off: the real API', async () => {
    vi.stubEnv('YNAB_SYNC_DEMO_YNAB_URL', 'http://127.0.0.1:4100');
    mocks.getYnabToken.mockReturnValue('REAL_TOKEN');
    const { getYnabClient } = await import('./ynab');

    getYnabClient();

    expect(mocks.ctorSpy).toHaveBeenCalledWith({ accessToken: 'REAL_TOKEN' });
  });
});

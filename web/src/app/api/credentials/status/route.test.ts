import { routeRequest } from '@/lib/test-support/route-request';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { CredentialReadError } from '@credentials/types';
import { BUILD_STAMP_GLOBAL } from '@sync/build-stamp';

// Mock the I/O boundary — the real `lib/credentials.ts` state machine runs on top of it, so
// this exercises the route end to end (just not against real 1Password).
const mocks = vi.hoisted(() => ({
  loadCredentialBundle: vi.fn(),
  writeNote: vi.fn(),
}));
vi.mock('@credentials/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/credential-store')>()),
  loadCredentialBundle: mocks.loadCredentialBundle,
}));
vi.mock('@credentials/op-note', () => ({ writeNote: mocks.writeNote }));

import { loadCredentials, __resetCredentialStateForTests } from '@/lib/credentials';
import { GET } from './route';

beforeEach(() => {
  __resetCredentialStateForTests();
  mocks.loadCredentialBundle.mockReset();
  mocks.writeNote.mockReset();
});

describe('GET /api/credentials/status', () => {
  it('returns unloaded before any load has happened', async () => {
    const res = GET(routeRequest('/api/credentials/status'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'unloaded' });
  });

  it('returns the ready projection (bank item names only) — never a secret value', async () => {
    mocks.loadCredentialBundle.mockReturnValue({
      schemaVersion: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      ynab: { accessToken: 'SENTINEL_TOKEN_VALUE' },
      banks: {
        BankHapoalim: {
          provider: 'hapoalim',
          fields: { userCode: 'SENTINEL_USER', password: 'SENTINEL_PW' },
        },
      },
    });
    await loadCredentials();

    const res = GET(routeRequest('/api/credentials/status'));
    const body = await res.json();

    expect(body).toEqual({ status: 'ready', bankItemNames: ['BankHapoalim'] });
    expect(JSON.stringify(body)).not.toMatch(/SENTINEL/);
  });

  describe('the build stamp (DECISIONS #140)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('carries the build the server runs, for the launcher to compare with its checkout', async () => {
      const stamp = { kind: 'build', commit: 'c'.repeat(40), builtAt: '2026-11-28T08:30:00.000Z' };
      vi.stubGlobal(BUILD_STAMP_GLOBAL, JSON.stringify(stamp));

      const body = await GET(routeRequest('/api/credentials/status')).json();

      expect(body).toEqual({ status: 'unloaded', build: stamp });
    });

    it('a dev server says so', async () => {
      vi.stubGlobal(BUILD_STAMP_GLOBAL, JSON.stringify({ kind: 'dev' }));

      const body = await GET(routeRequest('/api/credentials/status')).json();

      expect(body.build).toEqual({ kind: 'dev' });
    });

    it('is left out where no build defined it', async () => {
      expect(await GET(routeRequest('/api/credentials/status')).json()).not.toHaveProperty('build');
    });
  });

  it('surfaces an error status with its errorKind, without leaking anything but the message', async () => {
    mocks.loadCredentialBundle.mockImplementation(() => {
      throw new CredentialReadError('1Password is locked');
    });
    await loadCredentials();

    const res = GET(routeRequest('/api/credentials/status'));
    const body = await res.json();

    expect(body).toEqual({
      status: 'error',
      errorKind: 'read',
      errorMessage: '1Password is locked',
    });
  });
});

import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadCredentialBundle: vi.fn(),
  writeNote: vi.fn(),
}));
vi.mock('@credentials/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/credential-store')>()),
  loadCredentialBundle: mocks.loadCredentialBundle,
}));
vi.mock('@credentials/op-note', () => ({ writeNote: mocks.writeNote }));

import {
  loadCredentials,
  updateBankField,
  __resetCredentialStateForTests,
} from '@/lib/credentials';
import { POST } from './route';

function req() {
  return routeRequest('/api/credentials/persist', { method: 'POST' });
}

function loadBundleWithSentinel() {
  mocks.loadCredentialBundle.mockReturnValue({
    schemaVersion: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ynab: { accessToken: 'a' },
    banks: {
      BankHapoalim: {
        provider: 'hapoalim',
        fields: { userCode: 'u', password: 'OLD_SENTINEL_PW' },
      },
    },
  });
  return loadCredentials();
}

beforeEach(() => {
  __resetCredentialStateForTests();
  mocks.loadCredentialBundle.mockReset();
  mocks.writeNote.mockReset();
});

describe('POST /api/credentials/persist', () => {
  it('is a no-op when nothing is pending', async () => {
    const res = POST(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ persisted: true });
  });

  it('retries a failed write-back and reports success, never leaking the field value', async () => {
    await loadBundleWithSentinel();
    mocks.writeNote.mockImplementationOnce(() => {
      throw new Error('op locked');
    });
    updateBankField('BankHapoalim', 'password', 'NEW_SENTINEL_PW');

    mocks.writeNote.mockImplementationOnce(() => undefined);
    const res = POST(req());
    const body = await res.json();

    expect(body).toEqual({ persisted: true });
    expect(JSON.stringify(body)).not.toContain('SENTINEL');
  });

  it('reports failure (message only, never the field value) when the retry still fails', async () => {
    await loadBundleWithSentinel();
    mocks.writeNote.mockImplementation(() => {
      throw new Error('still locked');
    });
    updateBankField('BankHapoalim', 'password', 'NEW_SENTINEL_PW_2');

    const res = POST(req());
    const body = await res.json();

    expect(body).toEqual({ persisted: false, error: 'still locked' });
    expect(JSON.stringify(body)).not.toContain('SENTINEL');
  });

  it('rejects a cross-site POST', async () => {
    const res = POST(
      routeRequest('/api/credentials/persist', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site' },
      })
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'cross-origin request rejected' });
  });
});

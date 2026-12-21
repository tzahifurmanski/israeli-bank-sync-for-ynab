import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadCredentialBundle: vi.fn(),
  readTokenItem: vi.fn(),
  writeTokenItem: vi.fn(),
  writeNote: vi.fn(),
}));
vi.mock('@credentials/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/credential-store')>()),
  loadCredentialBundle: mocks.loadCredentialBundle,
}));
vi.mock('@credentials/op-note', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/op-note')>()),
  writeNote: mocks.writeNote,
}));
// The app's one write is the token item (DECISIONS #162); the note mock only proves it is unused.
vi.mock('@credentials/op-token-item', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/op-token-item')>()),
  readTokenItem: mocks.readTokenItem,
  writeTokenItem: mocks.writeTokenItem,
}));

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
      'OneZero-Alex': {
        provider: 'oneZero',
        fields: { email: 'e', password: 'p', otpLongTermToken: 'OLD_SENTINEL_TOKEN' },
      },
    },
  });
  return loadCredentials();
}

beforeEach(() => {
  __resetCredentialStateForTests();
  mocks.loadCredentialBundle.mockReset();
  mocks.readTokenItem.mockReset().mockReturnValue(null);
  mocks.writeTokenItem.mockReset();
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
    mocks.writeTokenItem.mockImplementationOnce(() => {
      throw new Error('op locked');
    });
    updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN');

    mocks.writeTokenItem.mockImplementationOnce(() => undefined);
    const res = POST(req());
    const body = await res.json();

    expect(body).toEqual({ persisted: true });
    expect(JSON.stringify(body)).not.toContain('SENTINEL');
    expect(mocks.writeTokenItem).toHaveBeenCalledTimes(2);
    expect(mocks.writeNote).not.toHaveBeenCalled();
  });

  it('reports failure (message only, never the field value) when the retry still fails', async () => {
    await loadBundleWithSentinel();
    mocks.writeTokenItem.mockImplementation(() => {
      throw new Error('still locked');
    });
    updateBankField('OneZero-Alex', 'otpLongTermToken', 'NEW_SENTINEL_TOKEN_2');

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

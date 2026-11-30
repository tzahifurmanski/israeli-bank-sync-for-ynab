import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CredentialReadError } from '@credentials/types';

const mocks = vi.hoisted(() => ({
  loadCredentialBundle: vi.fn(),
  writeNote: vi.fn(),
}));
vi.mock('@credentials/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@credentials/credential-store')>()),
  loadCredentialBundle: mocks.loadCredentialBundle,
}));
vi.mock('@credentials/op-note', () => ({ writeNote: mocks.writeNote }));

import { __resetCredentialStateForTests } from '@/lib/credentials';
import { POST } from './route';

function req() {
  return routeRequest('/api/credentials/reload', { method: 'POST' });
}

beforeEach(() => {
  __resetCredentialStateForTests();
  mocks.loadCredentialBundle.mockReset();
  mocks.writeNote.mockReset();
});

describe('POST /api/credentials/reload', () => {
  it('re-runs the load (the ONE op read) and returns ready on success', async () => {
    mocks.loadCredentialBundle.mockReturnValue({
      schemaVersion: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      ynab: { accessToken: 'SENTINEL_TOKEN' },
      banks: {},
    });

    const res = await POST(req());

    expect(mocks.loadCredentialBundle).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'ready', bankItemNames: [] });
    expect(JSON.stringify(body)).not.toContain('SENTINEL_TOKEN');
  });

  it('surfaces a read error (e.g. still locked) without leaking anything but the message', async () => {
    mocks.loadCredentialBundle.mockImplementation(() => {
      throw new CredentialReadError('op is locked');
    });

    const res = await POST(req());
    const body = await res.json();

    expect(body.status).toBe('error');
    expect(body.errorKind).toBe('read');
    expect(body.errorMessage).toContain('op is locked');
  });

  it('lets a user retry: a failed load followed by a successful reload recovers to ready', async () => {
    mocks.loadCredentialBundle.mockImplementationOnce(() => {
      throw new CredentialReadError('locked');
    });
    const first = await POST(req());
    expect((await first.json()).status).toBe('error');

    mocks.loadCredentialBundle.mockImplementationOnce(() => ({
      schemaVersion: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      ynab: { accessToken: 'a' },
      banks: {},
    }));
    const second = await POST(req());
    expect((await second.json()).status).toBe('ready');
  });

  it('rejects a cross-site POST before touching credentials', async () => {
    const res = await POST(
      routeRequest('/api/credentials/reload', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site' },
      })
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'cross-origin request rejected' });
    expect(mocks.loadCredentialBundle).not.toHaveBeenCalled();
  });
});

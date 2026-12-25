import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { GET, PATCH } from './route';

function patch(body: unknown) {
  return routeRequest('/api/preferences', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  current.root = mkdtempSync(path.join(tmpdir(), 'ynab-prefs-route-'));
});

afterEach(() => {
  rmSync(current.root, { recursive: true, force: true });
});

describe('GET /api/preferences', () => {
  it('defaults detailsInMemo to false', async () => {
    const res = await GET(routeRequest('/api/preferences'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ detailsInMemo: false });
  });
});

describe('PATCH /api/preferences', () => {
  it('persists detailsInMemo and returns the updated preferences', async () => {
    const res = await PATCH(patch({ detailsInMemo: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ detailsInMemo: true });

    const after = await GET(routeRequest('/api/preferences'));
    expect(await after.json()).toEqual({ detailsInMemo: true });
  });

  it('rejects a non-boolean detailsInMemo with 400', async () => {
    const res = await PATCH(patch({ detailsInMemo: 'yes' }));
    expect(res.status).toBe(400);
  });
});

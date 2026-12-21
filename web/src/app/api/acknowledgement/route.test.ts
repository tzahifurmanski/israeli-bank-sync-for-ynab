import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import {
  ACKNOWLEDGEMENT_RELATIVE_PATH,
  acknowledgementTextSha256,
  isYnabAcknowledged,
} from '@/lib/ynab-acknowledgement';
import { GET, POST } from './route';

function post(body: unknown, init: RequestInit = {}) {
  return routeRequest('/api/acknowledgement', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  });
}

beforeEach(() => {
  current.root = mkdtempSync(path.join(tmpdir(), 'ynab-ack-route-'));
});

afterEach(() => {
  rmSync(current.root, { recursive: true, force: true });
});

describe('GET /api/acknowledgement', () => {
  it("says whether the notice is acknowledged and gives the notice's hash", async () => {
    const res = GET(routeRequest('/api/acknowledgement'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      acknowledged: false,
      textSha256: acknowledgementTextSha256(),
    });
  });
});

describe('POST /api/acknowledgement', () => {
  it('records the acknowledgement for the current notice', async () => {
    const res = await POST(post({ textSha256: acknowledgementTextSha256() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ acknowledged: true });
    expect(existsSync(path.join(current.root, ACKNOWLEDGEMENT_RELATIVE_PATH))).toBe(true);
    expect(isYnabAcknowledged()).toBe(true);

    const after = GET(routeRequest('/api/acknowledgement'));
    expect(await after.json()).toMatchObject({ acknowledged: true });
  });

  it('refuses a hash of another notice with a 409, recording nothing', async () => {
    const res = await POST(post({ textSha256: 'b'.repeat(64) }));
    expect(res.status).toBe(409);
    expect(isYnabAcknowledged()).toBe(false);
  });

  it.each([
    ['malformed JSON', '{nope'],
    ['a body that is not an object', '[]'],
    ['a missing hash', {}],
    ['a hash that is not a string', { textSha256: 1 }],
  ])('refuses %s with a 400, recording nothing', async (_name, body) => {
    const res = await POST(post(body));
    expect(res.status).toBe(400);
    expect(isYnabAcknowledged()).toBe(false);
  });

  it('refuses a cross-site request before reading anything', async () => {
    const res = await POST(
      post(
        { textSha256: acknowledgementTextSha256() },
        {
          headers: {
            'Content-Type': 'application/json',
            'Sec-Fetch-Site': 'cross-site',
            Origin: 'https://evil.example',
          },
        }
      )
    );
    expect(res.status).toBe(403);
    expect(isYnabAcknowledged()).toBe(false);
  });
});

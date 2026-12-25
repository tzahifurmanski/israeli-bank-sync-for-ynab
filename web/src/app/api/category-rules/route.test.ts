import { logCapture } from '@/lib/test-support/log-capture';
import { routeRequest } from '@/lib/test-support/route-request';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const current = vi.hoisted(() => ({ root: '' }));
vi.mock('@/lib/project-root', () => ({ getProjectRoot: () => current.root }));

import { POST } from './route';

function post(body: unknown, init: RequestInit = {}) {
  return routeRequest('/api/category-rules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  });
}

beforeEach(() => {
  current.root = mkdtempSync(path.join(tmpdir(), 'ynab-category-rules-route-'));
  mkdirSync(path.join(current.root, 'config'), { recursive: true });
});

afterEach(() => {
  rmSync(current.root, { recursive: true, force: true });
});

describe('POST /api/category-rules', () => {
  it('writes an exact-payee rule with source: review to config/category-rules.json', async () => {
    const res = await POST(
      post({ payee: 'Cafe Aroma', sign: 'outflow', categoryName: 'Dining Out' })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ saved: true });
    expect(JSON.stringify(json)).not.toContain('Cafe Aroma');

    const onDisk = JSON.parse(
      readFileSync(path.join(current.root, 'config', 'category-rules.json'), 'utf-8')
    );
    expect(onDisk).toEqual({
      rules: [
        {
          payee: 'Cafe Aroma',
          sign: 'outflow',
          categoryName: 'Dining Out',
          source: 'review',
        },
      ],
    });
  });

  it('refuses an income-only category on an outflow rule with 400 (AC-2)', async () => {
    const res = await POST(
      post({ payee: 'Supermarket', sign: 'outflow', categoryName: 'Inflow: Ready to Assign' })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/income-only/i);
  });

  it('refuses when config/category-rules.json is broken and never overwrites it (AC-4)', async () => {
    const log = logCapture();
    await log.start();
    try {
      const rulesPath = path.join(current.root, 'config', 'category-rules.json');
      const broken = '{ "rules": [ { "pattern": "[unclosed", "categoryName": "Fuel" } ] }';
      writeFileSync(rulesPath, broken, 'utf-8');

      const res = await POST(
        post({ payee: 'Cafe Aroma', sign: 'outflow', categoryName: 'Dining Out' })
      );
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toContain('config/category-rules.json');
      expect(readFileSync(rulesPath, 'utf-8')).toBe(broken);

      expect((await log.records())[0]).toMatchObject({
        event: 'route.refused',
        error: {
          code: 'REQUEST_CONFLICT',
          message: 'config/category-rules.json is invalid',
        },
      });
      for (const secret of ['Cafe Aroma', 'Dining Out', '[unclosed', 'Fuel']) {
        expect(await log.text()).not.toContain(secret);
      }
    } finally {
      await log.stop();
    }
  });

  it('refuses invalid payloads with 400', async () => {
    expect((await POST(post({ payee: '', sign: 'outflow', categoryName: 'Fuel' }))).status).toBe(
      400
    );
    expect((await POST(post({ payee: 'P', sign: 'both', categoryName: 'Fuel' }))).status).toBe(400);
    expect((await POST(post({ payee: 'P', sign: 'outflow', categoryName: '' }))).status).toBe(400);
  });
});

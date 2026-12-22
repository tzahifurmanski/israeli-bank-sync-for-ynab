// @vitest-environment node
import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pageOf, PAGES, parseClientErrorReport, reportOf } from './client-error-report';
import { APP_DIR } from './test-support/route-files';

const CHUNK = '/_next/static/chunks/app/session/%5Bid%5D/page-1a2b3c.js';
const PROSE = 'Supermarket 7101 paid 1,234.50';

function thrown(message: string, frames: string[], name = 'TypeError'): Error {
  const error = new Error(message);
  error.name = name;
  error.stack = [`${name}: ${message}`, ...frames.map((f) => `    at fn (${f})`)].join('\n');
  return error;
}

describe('reportOf', () => {
  it('holds the class, the page and the places, and nothing of the message or the id', () => {
    const error = thrown(`cannot read ${PROSE}`, [
      `http://localhost:3141${CHUNK}:1:2345`,
      'http://localhost:3141/_next/static/chunks/main-9f.js:2:7',
    ]);
    const report = reportOf('render', error, '/session/s_7102');
    expect(report).toEqual({
      kind: 'render',
      name: 'TypeError',
      page: '/session/[id]',
      frames: [`${CHUNK}:1:2345`, '/_next/static/chunks/main-9f.js:2:7'],
    });
    expect(parseClientErrorReport({ ...report })).toEqual(report);
  });

  it('reads the places of the dev server too', () => {
    const place = 'webpack-internal:///(app-pages-browser)/./src/app/session/[id]/page.tsx:12:5';
    expect(reportOf('uncaught', thrown('x', [place]), '/')?.frames).toEqual([place]);
  });

  it('keeps at most ten places', () => {
    const many = Array.from({ length: 30 }, (_, i) => `http://localhost:3141${CHUNK}:1:${i + 1}`);
    expect(reportOf('uncaught', thrown('x', many), '/')?.frames).toHaveLength(10);
  });

  it.each([
    ['a made-up class name', thrown('x', [], PROSE), 'Error'],
    ['a string', PROSE, 'NonError'],
    ['an object', { payee: PROSE }, 'NonError'],
  ])('names %s by a fixed word', (_name, value, name) => {
    const report = reportOf('rejection', value, '/review');
    expect(report?.name).toBe(name);
    expect(JSON.stringify(report)).not.toContain('Supermarket');
  });

  it.each([
    ['a request the page gave up on', thrown('x', [], 'AbortError')],
    ["another program's error", thrown('x', ['chrome-extension://abc/inject.js:1:2'])],
  ])('is null for %s', (_name, value) => {
    expect(reportOf('uncaught', value, '/')).toBeNull();
  });
});

describe('the pages', () => {
  it("are the app's own", () => {
    const pages: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (entry === 'page.tsx')
          pages.push(`/${relative(APP_DIR, dir).split(sep).join('/')}`);
      }
    };
    walk(APP_DIR);
    expect([...PAGES].sort()).toEqual(pages.sort());
  });

  it.each([
    ['/', '/'],
    ['/reconcile/3f2b0c1e', '/reconcile/[accountId]'],
    ['/session/a/b', 'other'],
    [`/${PROSE}`, 'other'],
  ])('%s is %s', (pathname, page) => {
    expect(pageOf(pathname)).toBe(page);
  });
});

describe('parseClientErrorReport', () => {
  const good = { kind: 'uncaught', name: 'RangeError', page: '/', frames: [`${CHUNK}:1:2`] };

  it('drops everything that is not part of a report', () => {
    expect(parseClientErrorReport({ ...good, message: PROSE })).toEqual(good);
  });

  it.each([
    ['another kind', { kind: 'x' }],
    ['prose for a name', { name: PROSE }],
    ['a name with no error in it', { name: 'Supermarket' }],
    ['a page with an id', { page: '/session/s_7102' }],
    ['no list of places', { frames: 'x' }],
    ['prose for a place', { frames: [`${CHUNK}:1:2 ${PROSE}`] }],
    ['a place in a file of another site', { frames: ['http://evil.example/x.js:1:2'] }],
    ['too many places', { frames: Array.from({ length: 11 }, () => `${CHUNK}:1:2`) }],
  ])('is null for %s', (_name, over) => {
    expect(parseClientErrorReport({ ...good, ...over })).toBeNull();
  });
});

/**
 * Tests for the values-free login check (DECISIONS #96): did the bank's login request carry
 * the saved credentials? Only a yes/no ever leaves the module.
 */

import { describe, it, expect } from '@jest/globals';
import { EventEmitter } from 'events';
import {
  LOGIN_REQUEST_URLS,
  createLoginWatch,
  submittedMatchesSaved,
  type ScraperPage,
} from './login-check.js';

// Pseudonymous test values (DECISIONS #92): never real credentials.
const USER = 'alex7101';
const PASS = 'Pa55-w0rd!';

describe('submittedMatchesSaved', () => {
  it('is true when both saved values are string values of the JSON body, whatever the keys', () => {
    expect(submittedMatchesSaved(JSON.stringify({ a: USER, b: PASS, c: 'x' }), [USER, PASS])).toBe(
      true
    );
  });

  it('finds values nested in objects and arrays', () => {
    const body = JSON.stringify({ form: { fields: [{ v: USER }, { v: PASS }] }, n: 1 });
    expect(submittedMatchesSaved(body, [USER, PASS])).toBe(true);
  });

  it('is false when the password arrived one character short', () => {
    const body = JSON.stringify({ userName: USER, password: PASS.slice(0, -1) });
    expect(submittedMatchesSaved(body, [USER, PASS])).toBe(false);
  });

  it('is false when part of the password landed in the username field', () => {
    const body = JSON.stringify({ userName: USER + PASS.slice(4), password: PASS.slice(0, 4) });
    expect(submittedMatchesSaved(body, [USER, PASS])).toBe(false);
  });

  it('reads a form-encoded body too', () => {
    const body = new URLSearchParams({ userName: USER, password: PASS }).toString();
    expect(submittedMatchesSaved(body, [USER, PASS])).toBe(true);
    const short = new URLSearchParams({ userName: USER, password: 'nope' }).toString();
    expect(submittedMatchesSaved(short, [USER, PASS])).toBe(false);
  });

  it('is undefined (unknown) for no body, an empty body or a body it cannot read', () => {
    expect(submittedMatchesSaved(undefined, [USER, PASS])).toBeUndefined();
    expect(submittedMatchesSaved('', [USER, PASS])).toBeUndefined();
    expect(submittedMatchesSaved('not json at all', [USER, PASS])).toBeUndefined();
    expect(submittedMatchesSaved('42', [USER, PASS])).toBeUndefined();
  });
});

const CAL_LOGIN = LOGIN_REQUEST_URLS.visaCal as string;

interface FakeRequestInit {
  url?: string;
  method?: string;
  postData?: () => string | undefined;
  fetchPostData?: () => Promise<string | undefined>;
}

function fakeRequest(init: FakeRequestInit = {}) {
  const body = JSON.stringify({ userName: USER, password: PASS });
  return {
    url: () => init.url ?? CAL_LOGIN,
    method: () => init.method ?? 'POST',
    postData: init.postData ?? (() => body),
    hasPostData: () => true,
    fetchPostData: init.fetchPostData ?? (() => Promise.resolve(body)),
  };
}

function fakeResponse(request: ReturnType<typeof fakeRequest>, status: number) {
  return { url: () => request.url(), status: () => status, request: () => request };
}

function fakePage(): EventEmitter & ScraperPage {
  return new EventEmitter() as EventEmitter & ScraperPage;
}

describe('createLoginWatch', () => {
  it('watches only Visa Cal: no other provider has a known login request', () => {
    expect(Object.keys(LOGIN_REQUEST_URLS)).toEqual(['visaCal']);
  });

  it('records that the login POST was sent, that it matched, and its status', async () => {
    const watch = createLoginWatch(CAL_LOGIN, [USER, PASS]);
    const page = fakePage();
    watch.attach(page);
    const request = fakeRequest();
    page.emit('request', request);
    page.emit('response', fakeResponse(request, 400));
    expect(await watch.result()).toEqual({ submitted: true, matchesSaved: true, status: 400 });
  });

  it('a body that differs from the saved values reads as not matching', async () => {
    const watch = createLoginWatch(CAL_LOGIN, [USER, PASS]);
    const page = fakePage();
    watch.attach(page);
    page.emit('request', fakeRequest({ postData: () => JSON.stringify({ u: USER, p: 'x' }) }));
    expect(await watch.result()).toEqual({ submitted: true, matchesSaved: false });
  });

  it('ignores other URLs and a non-POST (preflight) to the login URL', async () => {
    const watch = createLoginWatch(CAL_LOGIN, [USER, PASS]);
    const page = fakePage();
    watch.attach(page);
    const other = fakeRequest({ url: 'https://connect.cal-online.co.il/col-rest/calconnect/x' });
    page.emit('request', other);
    page.emit('response', fakeResponse(other, 200));
    const preflight = fakeRequest({ method: 'OPTIONS' });
    page.emit('request', preflight);
    page.emit('response', fakeResponse(preflight, 204));
    expect(await watch.result()).toEqual({ submitted: false });
  });

  it('fetches the body when the request event did not carry it', async () => {
    const watch = createLoginWatch(CAL_LOGIN, [USER, PASS]);
    const page = fakePage();
    watch.attach(page);
    page.emit('request', fakeRequest({ postData: () => undefined }));
    expect(await watch.result()).toEqual({ submitted: true, matchesSaved: true });
  });

  it('fetches the body when reading it off the request event throws', async () => {
    const watch = createLoginWatch(CAL_LOGIN, [USER, PASS]);
    const page = fakePage();
    watch.attach(page);
    const request = fakeRequest({
      postData: () => {
        throw new Error('not in the event');
      },
    });
    page.emit('request', request);
    expect(await watch.result()).toEqual({ submitted: true, matchesSaved: true });
  });

  it('a fetch that throws synchronously stays unknown, and never becomes an unhandled rejection', async () => {
    const watch = createLoginWatch(CAL_LOGIN, [USER, PASS]);
    const page = fakePage();
    watch.attach(page);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      page.emit(
        'request',
        fakeRequest({
          postData: () => undefined,
          fetchPostData: () => {
            throw new Error(`body ${PASS}`);
          },
        })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
      expect(await watch.result()).toEqual({ submitted: true });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a body that cannot be read stays unknown, and the error never escapes', async () => {
    const watch = createLoginWatch(CAL_LOGIN, [USER, PASS]);
    const page = fakePage();
    watch.attach(page);
    const throwing = fakeRequest({
      postData: () => {
        throw new Error(`body ${PASS}`);
      },
      fetchPostData: () => Promise.reject(new Error(`body ${PASS}`)),
    });
    expect(() => page.emit('request', throwing)).not.toThrow();
    const result = await watch.result();
    expect(result).toEqual({ submitted: true });
    expect(JSON.stringify(result)).not.toContain(PASS);
  });

  it('a later login POST replaces the earlier one (the last attempt is the one judged)', async () => {
    const watch = createLoginWatch(CAL_LOGIN, [USER, PASS]);
    const page = fakePage();
    watch.attach(page);
    const first = fakeRequest({ postData: () => JSON.stringify({ u: USER, p: 'x' }) });
    page.emit('request', first);
    page.emit('response', fakeResponse(first, 400));
    const second = fakeRequest();
    page.emit('request', second);
    page.emit('response', fakeResponse(second, 200));
    expect(await watch.result()).toEqual({ submitted: true, matchesSaved: true, status: 200 });
  });

  it("a late answer to an earlier attempt never lands on the latest attempt's status", async () => {
    const watch = createLoginWatch(CAL_LOGIN, [USER, PASS]);
    const page = fakePage();
    watch.attach(page);
    const first = fakeRequest();
    page.emit('request', first);
    const second = fakeRequest();
    page.emit('request', second);
    page.emit('response', fakeResponse(first, 400));
    expect(await watch.result()).toEqual({ submitted: true, matchesSaved: true });
  });

  it('reports nothing when the page never opened (attach was never called)', async () => {
    expect(await createLoginWatch(CAL_LOGIN, [USER, PASS]).result()).toBeUndefined();
  });
});

/**
 * A values-free check of what a bank's login request carried (DECISIONS #96).
 *
 * On 2026-11-14 Cal rejected a Visa Cal sign-in as "wrong username or password" with the
 * same saved password that had signed in 15 minutes earlier. Two causes fit: the browser
 * submitted different text (a lost keystroke while the library types into Cal's iframe), or
 * Cal rejected correct details on its side. This watch tells them apart next time: it reads
 * the login POST the page sends and says only whether the saved values were in it.
 *
 * The request body holds the password. It is compared in memory, inside the handler, and
 * nothing derived from it leaves this module except a boolean. Every handler swallows its
 * own errors without keeping a message, since a parse error could quote the body.
 */

import type { ScraperOptions } from 'israeli-bank-scrapers';
import type { LoginCheckResult, ProviderType } from './types.js';

/** The puppeteer page the library hands to `preparePage`. */
export type ScraperPage = Parameters<NonNullable<ScraperOptions['preparePage']>>[0];

/**
 * The login request per provider, where one is known. Visa Cal's is the endpoint in its
 * measured error-frame URL (patch hunk 5, `patches.test.ts` `CAL_LOGIN_ERROR_FRAME_URL`).
 */
export const LOGIN_REQUEST_URLS: Partial<Record<ProviderType, string>> = {
  visaCal: 'https://connect.cal-online.co.il/col-rest/calconnect/authentication/login',
};

/** A form-encoded body: `key=value` pairs joined by `&`. */
const FORM_ENCODED = /^[^=&]+=[^&]*(?:&[^=&]+=[^&]*)*$/;

function stringLeaves(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') {
    into.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) stringLeaves(item, into);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) stringLeaves(item, into);
  }
}

function bodyValues(body: string): Set<string> | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === 'object') {
      const values = new Set<string>();
      stringLeaves(parsed, values);
      return values;
    }
    return undefined;
  } catch {
    // silent-ok: a body that is not JSON may be a form, which is read here.
    return FORM_ENCODED.test(body) ? new Set(new URLSearchParams(body).values()) : undefined;
  }
}

/**
 * True when every saved value is exactly one of the body's string values (JSON leaves, at
 * any depth, or form fields), false when the body was read and one is missing, undefined
 * when there is no body or it cannot be read. Key names are never assumed.
 */
export function submittedMatchesSaved(
  body: string | undefined,
  saved: readonly string[]
): boolean | undefined {
  if (!body) return undefined;
  const values = bodyValues(body);
  if (!values) return undefined;
  return saved.every((value) => values.has(value));
}

/** Watches one page for one login request; `result()` waits for any body still being read. */
export interface LoginWatch {
  attach(page: ScraperPage): void;
  /** The last login POST's check; undefined when the page never opened. */
  result(): Promise<LoginCheckResult | undefined>;
}

/** The parts of puppeteer's `HTTPRequest` the watch reads. */
interface WatchedRequest {
  url(): string;
  method(): string;
  postData(): string | undefined;
  fetchPostData(): Promise<string | undefined>;
}

/** The parts of puppeteer's `HTTPResponse` the watch reads. */
interface WatchedResponse {
  status(): number;
  request(): object;
}

/**
 * Whether the request's body carried the saved values. Never rejects: an unhandled rejection
 * would end the worker, and a read error could quote the body.
 */
async function judgeBody(
  request: WatchedRequest,
  saved: readonly string[]
): Promise<boolean | undefined> {
  let body: string | undefined;
  try {
    body = request.postData();
  } catch {
    // silent-ok: not in the event: fetch it below.
  }
  if (body === undefined) {
    try {
      body = await request.fetchPostData();
    } catch {
      // silent-ok: Unreadable, whether it threw or rejected: the match stays unknown.
    }
  }
  return submittedMatchesSaved(body, saved);
}

export function createLoginWatch(url: string, saved: readonly string[]): LoginWatch {
  // Undefined until the page opens; then the latest login POST's check.
  let check: LoginCheckResult | undefined;
  let pending: Promise<void> = Promise.resolve();
  // A response is matched to its own request, so a late answer to an earlier attempt
  // never lands on the latest one.
  const checks = new WeakMap<object, LoginCheckResult>();

  const onRequest = (request: WatchedRequest): void => {
    try {
      if (request.url() !== url || request.method() !== 'POST') return;
      const current: LoginCheckResult = { submitted: true };
      check = current;
      checks.set(request, current);
      pending = judgeBody(request, saved).then((matchesSaved) => {
        if (matchesSaved !== undefined) current.matchesSaved = matchesSaved;
      });
    } catch {
      // silent-ok: never let a watch break the scrape, and keep no message: it could quote the body.
    }
  };

  const onResponse = (response: WatchedResponse): void => {
    try {
      const own = checks.get(response.request());
      if (own) own.status = response.status();
    } catch {
      // silent-ok: as for the request above.
    }
  };

  return {
    attach(page): void {
      check = { submitted: false };
      const on = page.on.bind(page) as (event: string, handler: (arg: never) => void) => unknown;
      on('request', onRequest);
      on('response', onResponse);
    },
    async result(): Promise<LoginCheckResult | undefined> {
      await pending;
      return check && { ...check };
    },
  };
}

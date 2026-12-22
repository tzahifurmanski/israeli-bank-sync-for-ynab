import {
  classifyScraperError,
  describeScraperError,
  CHROME_INSTALL_COMMAND,
  CHROME_NOT_INSTALLED_MESSAGE,
  collectJobSecretValues,
  isChromeNotInstalled,
  buildSetupFailureEvents,
  HEADLESS_PROVIDERS,
  INTERACTIVE_PROVIDERS,
  isCalDashboardNotLoaded,
  isWorkerChildReport,
  jobErrorEvent,
  nonJsonResponseMessage,
  offersManualRetry,
  RETRY_SIGN_IN_PROVIDERS,
  retryableSignInFailure,
  shouldRetrySignIn,
  type JobCredentials,
} from './sync-events.js';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ONE_ZERO_CLIENT_PEM_ENV,
  loadOneZeroClientCert,
} from 'israeli-bank-scrapers/lib/scrapers/one-zero-client-cert.js';
import { CREDENTIAL_FIELDS } from '../../mcp-servers/israeli-banks/src/types.js';

describe('collectJobSecretValues', () => {
  it('flattens the YNAB token plus every bank credential field value', () => {
    const credentials: JobCredentials = {
      ynabAccessToken: 'SENTINEL_YNAB_TOKEN',
      banks: {
        BankHapoalim: { userCode: 'SENTINEL_USER_CODE', password: 'SENTINEL_PASSWORD_1' },
        Isracard: {
          id: 'SENTINEL_ID',
          card6Digits: 'SENTINEL_6DIG',
          password: 'SENTINEL_PASSWORD_2',
        },
      },
    };

    const values = collectJobSecretValues(credentials);

    expect(values).toEqual(
      expect.arrayContaining([
        'SENTINEL_YNAB_TOKEN',
        'SENTINEL_USER_CODE',
        'SENTINEL_PASSWORD_1',
        'SENTINEL_ID',
        'SENTINEL_6DIG',
        'SENTINEL_PASSWORD_2',
      ])
    );
    expect(values).toHaveLength(6);
  });

  it('skips empty-string field values', () => {
    const credentials: JobCredentials = {
      ynabAccessToken: 'SENTINEL_YNAB_TOKEN',
      banks: { BankHapoalim: { userCode: '', password: 'SENTINEL_PASSWORD' } },
    };

    expect(collectJobSecretValues(credentials)).toEqual([
      'SENTINEL_YNAB_TOKEN',
      'SENTINEL_PASSWORD',
    ]);
  });

  it('does not dedupe (callers rely on registerSecretValues, a Set, for that)', () => {
    const credentials: JobCredentials = {
      ynabAccessToken: 'SENTINEL_TOKEN',
      banks: {
        'Isracard-7107': {
          id: 'SENTINEL_ID',
          card6Digits: 'SENTINEL_6DIG',
          password: 'SENTINEL_PW',
        },
        'Isracard-7108': {
          id: 'SENTINEL_ID',
          card6Digits: 'SENTINEL_6DIG',
          password: 'SENTINEL_PW',
        },
      },
    };

    const values = collectJobSecretValues(credentials);

    expect(values.filter((v) => v === 'SENTINEL_ID')).toHaveLength(2);
  });

  it('handles an empty banks map (still returns the token)', () => {
    const credentials: JobCredentials = { ynabAccessToken: 'SENTINEL_TOKEN', banks: {} };
    expect(collectJobSecretValues(credentials)).toEqual(['SENTINEL_TOKEN']);
  });

  it('skips an empty ynabAccessToken', () => {
    const credentials: JobCredentials = { ynabAccessToken: '', banks: {} };
    expect(collectJobSecretValues(credentials)).toEqual([]);
  });
});

describe('the config error type (DECISIONS #122)', () => {
  it('jobErrorEvent is the one job-wide failure event', () => {
    expect(jobErrorEvent('config', 'config/accounts.json is missing.')).toEqual({
      v: 1,
      accountId: '',
      type: 'job-error',
      errorType: 'config',
      message: 'config/accounts.json is missing.',
    });
  });

  // Config is named only by the app's own producers: a bank's text that mentions a config
  // path, the word "configuration" or a JSON file must keep its usual class.
  it.each<[string, string, string, string]>([
    ['max', 'generic', 'Failed to load config/accounts.json: request timed out', 'network'],
    [
      'isracard',
      'generic',
      'configuration error: HTTP 429 at /config/provider-rules.json',
      'blocked',
    ],
    ['visaCal', 'invalidPassword', 'config/accounts.json says password', 'auth'],
    ['max', 'generic', 'Unexpected configuration of the login page (config.json)', 'unknown'],
    ['hapoalim', 'generic', 'ECONNRESET while reading config/category-rules.json', 'network'],
  ])(
    'a %s failure mentioning a config file stays out of config: "%s %s"',
    (provider, type, message, expected) => {
      const classified = classifyScraperError(provider, type, message);

      expect(classified).toBe(expected);
      expect(describeScraperError(provider, type, message, 'Item').type).not.toBe('config');
    }
  );
});

describe('classifyScraperError', () => {
  describe('legacy classification (unchanged behavior via the new provider-aware signature)', () => {
    it('classifies anti-automation / rate-limit failures as blocked', () => {
      expect(classifyScraperError('isracard', 'generic', 'Block Automation detected')).toBe(
        'blocked'
      );
      expect(classifyScraperError('isracard', 'generic', 'HTTP 429 Too Many Requests')).toBe(
        'blocked'
      );
      expect(classifyScraperError('max', 'generic', 'automation check failed')).toBe('blocked');
    });

    it('classifies credential failures as auth (errorType or message)', () => {
      expect(classifyScraperError('max', 'invalidPassword', 'login failed')).toBe('auth');
      expect(classifyScraperError('max', 'changePassword', 'must change')).toBe('auth');
      expect(classifyScraperError('visaCal', 'generic', 'wrong password provided')).toBe('auth');
    });

    it('classifies transport failures as network (errorType or message)', () => {
      expect(classifyScraperError('max', 'timeout', 'navigation exceeded')).toBe('network');
      expect(classifyScraperError('max', 'generic', 'Navigation timeout of 120000 ms')).toBe(
        'network'
      );
      expect(classifyScraperError('max', 'generic', 'network unreachable')).toBe('network');
    });

    it('falls back to unknown for anything unrecognized', () => {
      expect(classifyScraperError('max', 'generic', 'something else entirely')).toBe('unknown');
    });

    it('keeps the blocked check first (a 429 wins over a password mention)', () => {
      expect(classifyScraperError('max', 'invalidPassword', 'HTTP 429')).toBe('blocked');
    });

    // A selector-timeout message that happens to name the selector it was
    // waiting on (e.g. "#password") used to hit the loose `password` substring
    // check before the timeout check ever ran, misclassifying a plain navigation
    // timeout as an auth failure.
    it('classifies a timeout before a password mention (timeout wins)', () => {
      expect(
        classifyScraperError('max', 'timeout', 'waiting for selector #password timed out')
      ).toBe('network');
    });

    // The old `block`/`429`/`automation` checks were loose, unanchored substrings
    // on the WHOLE lowercased `${errorType} ${message}` — a browser console message
    // that merely contains the word "block" (nothing to do with a bank's anti-
    // automation defenses) must not be classified as a bank block.
    it('does not classify unrelated browser noise mentioning "block" as an anti-automation block', () => {
      expect(
        classifyScraperError(
          'hapoalim',
          'generic',
          'Blocked a frame with origin "https://x" from accessing a cross-origin frame'
        )
      ).toBe('unknown');
    });

    // Recognize common Node/fetch transport error codes, not just the loose
    // 'network'/'timeout' substrings.
    it('classifies ECONNRESET as network', () => {
      expect(classifyScraperError('max', 'generic', 'ECONNRESET')).toBe('network');
    });
  });

  // Max with a wrong saved password (2026-09-27): no error popup the library knows, so
  // the page sits on /login until the post-login waitForRedirect gives up.
  describe('stalled login', () => {
    it('classifies a login page that never redirected as auth, not network', () => {
      expect(
        classifyScraperError(
          'max',
          'timeout',
          'waiting for redirect from https://www.max.co.il/login?ReturnURL=https:%2F%2Fx'
        )
      ).toBe('auth');
    });

    it('still classifies any other timeout as network', () => {
      expect(classifyScraperError('max', 'timeout', 'waiting for url to be https://x')).toBe(
        'network'
      );
    });
  });

  describe('oneZero tokenExpired detection', () => {
    it("matches the real empty-token error string ('Invalid otpLongTermToken')", () => {
      expect(classifyScraperError('oneZero', 'GENERIC', 'Invalid otpLongTermToken')).toBe(
        'tokenExpired'
      );
    });

    it('matches the real getIdToken destructure TypeError (rejected/expired token)', () => {
      // base-scraper.js catches the destructure throw from one-zero.js's login()
      // and wraps it as a GENERIC error with the TypeError's message verbatim.
      expect(
        classifyScraperError(
          'oneZero',
          'GENERIC',
          "Cannot destructure property 'idToken' of 'getIdTokenResponse.resultData' as it is undefined."
        )
      ).toBe('tokenExpired');
    });

    // Verbatim from the owner's 2026-09-28 sync on Node 26: `getIdToken` answered the
    // stale token with `{"errorResponse":{"type":"ErrorInvalidToken"}}` (no
    // `resultData`), and modern V8 words the destructure failure this way — no
    // `resultData` anywhere in the message.
    it.each([
      ["Cannot read properties of undefined (reading 'idToken')"],
      ["Cannot read properties of undefined (reading 'accessToken')"],
    ])('matches the modern-V8 destructure TypeError: %s', (message) => {
      expect(classifyScraperError('oneZero', 'GENERIC', message)).toBe('tokenExpired');
      expect(classifyScraperError('max', 'GENERIC', message)).not.toBe('tokenExpired');
    });

    // Patch hunk 4's ported mapIdentityError (DECISIONS #94) returns a result instead of the
    // TypeError: a saved idToken refused at /sessions/token is TWO_FACTOR_RETRIEVER_MISSING
    // (unknown to ScraperClient, so `generic`) with this text, and a spent opaque OTP token at
    // /getIdToken is INVALID_PASSWORD carrying the bare type. Both mean "get a new code".
    it.each([
      [
        'twoFactorRetrieverMissing',
        'Saved OneZero authentication token expired or was revoked; SMS OTP verification is required',
      ],
      ['twoFactorRetrieverMissing', 'a reworded message'],
      ['invalidPassword', 'ErrorInvalidToken'],
      ['invalidPassword', 'ErrorIdTokenRevoke'],
    ])('matches the patched login refusal (%s) %s', (errorType, message) => {
      expect(classifyScraperError('oneZero', errorType, message)).toBe('tokenExpired');
      expect(classifyScraperError('max', errorType, message)).not.toBe('tokenExpired');
    });

    it('a different identity error type keeps its own class (a wrong password is auth)', () => {
      expect(classifyScraperError('oneZero', 'invalidPassword', 'ErrorInvalidPassword')).toBe(
        'auth'
      );
    });

    it('matches each pattern individually', () => {
      expect(classifyScraperError('oneZero', 'GENERIC', 'no resultData in response')).toBe(
        'tokenExpired'
      );
      expect(classifyScraperError('oneZero', 'GENERIC', 'otpLongTermToken rejected')).toBe(
        'tokenExpired'
      );
    });

    it('matches case-insensitively', () => {
      expect(classifyScraperError('oneZero', 'GENERIC', 'OTPLONGTERMTOKEN rejected')).toBe(
        'tokenExpired'
      );
      expect(classifyScraperError('oneZero', 'GENERIC', 'no RESULTDATA here')).toBe('tokenExpired');
    });

    // The provider match was exact-case (`provider === 'oneZero'`) while the message
    // regex was already `/i` — a provider string spelled differently (e.g. lowercased
    // by an upstream normalization) silently skipped the tokenExpired branch entirely.
    it('matches the token signature case-insensitively on the PROVIDER string too', () => {
      expect(classifyScraperError('onezero', 'generic', 'Invalid otpLongTermToken')).toBe(
        'tokenExpired'
      );
      expect(classifyScraperError('ONEZERO', 'generic', 'Invalid otpLongTermToken')).toBe(
        'tokenExpired'
      );
    });

    it('does NOT fire on transport failures that embed the /getIdToken URL (node-fetch FetchError)', () => {
      // The identity server being unreachable / returning garbage is a network
      // problem, not an expired token — the URL substring must not trip the
      // classifier into sending the user through a pointless OTP refresh.
      //
      // The first message's `getaddrinfo ENOTFOUND` is now recognized by the
      // (deliberately tightened) network rule as a genuine transport failure and pins
      // 'network' rather than the old 'unknown' — a real DNS resolution failure IS a
      // network problem, so this is a more accurate classification, not a regression.
      // The second message contains none of the recognized codes/keywords and still
      // pins 'unknown'.
      expect(
        classifyScraperError(
          'oneZero',
          'GENERIC',
          'request to https://identity.tfd-bank.com/v1//getIdToken failed, reason: getaddrinfo ENOTFOUND identity.tfd-bank.com'
        )
      ).toBe('network');
      // An HTML page where JSON was expected is NOT a token problem either — it is the
      // server's bot wall (see 'non-JSON response detection' below), so `blocked`.
      expect(
        classifyScraperError(
          'oneZero',
          'GENERIC',
          'invalid json response body at https://identity.tfd-bank.com/v1//getIdToken reason: Unexpected token < in JSON at position 0'
        )
      ).toBe('blocked');
    });

    it('never fires for a non-oneZero provider — the same messages fall through to legacy rules', () => {
      expect(classifyScraperError('max', 'GENERIC', 'Invalid otpLongTermToken')).toBe('unknown');
      expect(
        classifyScraperError(
          'isracard',
          'GENERIC',
          "Cannot destructure property 'idToken' of 'getIdTokenResponse.resultData' as it is undefined."
        )
      ).toBe('unknown');
    });

    it('classifies an unrelated oneZero failure via the legacy rules', () => {
      expect(classifyScraperError('oneZero', 'timeout', 'navigation exceeded')).toBe('network');
      expect(classifyScraperError('oneZero', 'generic', 'HTTP 429 Block Automation')).toBe(
        'blocked'
      );
      expect(classifyScraperError('oneZero', 'generic', 'something else entirely')).toBe('unknown');
    });
  });

  describe('non-JSON response detection (a bot wall answering a JSON API)', () => {
    // Verbatim from the 2026-09-27 OneZero failure (Cloudflare 403 "Attention Required!"
    // page, node-fetch's parse error on Node >= 20).
    const LIVE_NODE_FETCH =
      'invalid json response body at https://identity.tfd-bank.com/v1//getIdToken reason: Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON';
    // The patched library's own wording (patches/israeli-bank-scrapers+6.13.3.patch, fetch.js).
    const PATCHED_FETCH_POST =
      'sending a request to the institute server returned with status code 403 and a non-JSON body';

    it.each([
      ['node-fetch parse error on an HTML page', LIVE_NODE_FETCH],
      ['patched fetchPost status + non-JSON body', PATCHED_FETCH_POST],
    ])('%s → blocked, for oneZero and any other provider', (_label, message) => {
      expect(classifyScraperError('oneZero', 'GENERIC', message)).toBe('blocked');
      expect(classifyScraperError('max', 'generic', message)).toBe('blocked');
    });

    it('a resultData token failure still wins (rule order)', () => {
      expect(
        classifyScraperError(
          'oneZero',
          'GENERIC',
          "Cannot destructure property 'idToken' of 'getIdTokenResponse.resultData' as it is undefined."
        )
      ).toBe('tokenExpired');
    });

    it('a JSON parse error that is not an HTML page stays unclassified', () => {
      expect(
        classifyScraperError(
          'max',
          'generic',
          'invalid json response body at https://x.invalid/api reason: Unexpected end of JSON input'
        )
      ).toBe('unknown');
    });
  });
});

describe('nonJsonResponseMessage', () => {
  it('rewrites a non-JSON response into a readable, provider-named explanation', () => {
    expect(
      nonJsonResponseMessage(
        'oneZero',
        'sending a request to the institute server returned with status code 403 and a non-JSON body'
      )
    ).toBe(
      "oneZero's server answered with a web page instead of data (HTTP 403) — usually its bot " +
        'protection refusing the request. This is not a password or token problem; nothing was imported.'
    );
  });

  it('omits the status when the message does not carry one', () => {
    expect(
      nonJsonResponseMessage(
        'oneZero',
        'invalid json response body at https://identity.tfd-bank.com/v1//getIdToken reason: Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON'
      )
    ).toBe(
      "oneZero's server answered with a web page instead of data — usually its bot " +
        'protection refusing the request. This is not a password or token problem; nothing was imported.'
    );
  });

  it('returns null for any other failure', () => {
    expect(nonJsonResponseMessage('max', 'HTTP 429: Block Automation')).toBeNull();
  });
});

describe('describeScraperError', () => {
  const MAX_STALL = 'waiting for redirect from https://www.max.co.il/login?ReturnURL=https:%2F%2Fx';

  it('turns a stalled login into a sign-in message naming the entry, raw detail kept', () => {
    const { type, message } = describeScraperError('max', 'timeout', MAX_STALL, 'Max');
    expect(type).toBe('auth');
    expect(message).toMatch(/^Sign-in failed — check the saved password\./);
    expect(message).toContain('the "Max" entry in the 1Password credentials note');
    expect(message).not.toContain('SMS');
    expect(message.endsWith(`(${MAX_STALL})`)).toBe(true);
  });

  it('also names the unfinished browser step for an interactive provider', () => {
    const raw = 'waiting for redirect from https://login.bankhapoalim.co.il/ng-portals/auth/he/';
    const { message } = describeScraperError('hapoalim', 'timeout', raw, 'BankHapoalim');
    expect(message).toContain('sign-in, SMS or "verify you are human" step in the browser window');
  });

  it('explains a rejected password', () => {
    expect(
      describeScraperError(
        'max',
        'invalidPassword',
        'Login failed with INVALID_PASSWORD error',
        'Max'
      )
    ).toEqual({
      type: 'auth',
      message:
        'Sign-in failed — wrong username or password. Fix the "Max" entry in the 1Password ' +
        'credentials note and sync again.',
    });
  });

  // DECISIONS #100, measured 2026-11-15: OneZero keeps ONE phone sign-in per account. Signing in
  // to the OneZero phone app revoked the saved idToken (`/sessions/token` → 401
  // `ErrorIdTokenRevoke`), which the library reports as TWO_FACTOR_RETRIEVER_MISSING.
  it('explains a refused saved OneZero token: the phone app signs this app out', () => {
    expect(
      describeScraperError(
        'oneZero',
        'twoFactorRetrieverMissing',
        'Saved OneZero authentication token expired or was revoked; SMS OTP verification is required',
        'OneZero'
      )
    ).toEqual({
      type: 'tokenExpired',
      message:
        'OneZero signed this app out. The usual cause is a sign-in on the OneZero phone app: ' +
        'OneZero keeps one phone sign-in per account. Click "Refresh token" for one phone call; ' +
        'that signs the phone app out in turn.',
    });
  });

  it('keeps the text of any other OneZero token failure (a legacy one-time token)', () => {
    const raw = "Cannot read properties of undefined (reading 'idToken')";
    expect(describeScraperError('oneZero', 'generic', raw, 'OneZero')).toEqual({
      type: 'tokenExpired',
      message: raw,
    });
  });

  // DECISIONS #106, measured 2026-11-16: Cal accepted the sign-in (login POST 200, saved values),
  // then its dashboard never wrote sessionStorage `init` within the library's 10 s wait. These
  // are israeli-bank-scrapers 6.13.0's own texts (lib/scrapers/visa-cal.js, `getCards` and
  // `getAuthorizationHeader`); the first is the one the sync screen showed, with TIMEOUT.
  describe('a Cal dashboard that never loaded after the sign-in', () => {
    const NOT_LOADED: ReadonlyArray<[errorType: string, raw: string]> = [
      ['timeout', 'get init data in session storage'],
      ['generic', 'could not find "init" data in session storage'],
      ['timeout', 'get authorization header with valid token in session storage'],
    ];

    it.each(NOT_LOADED)('explains %s "%s" as a Cal-side failure, raw text kept', (et, raw) => {
      const { type, message } = describeScraperError('visaCal', et, raw, 'Visa-Sam');
      expect(type).toBe('network');
      expect(message).toBe(
        'Cal accepted the sign-in, but its website never finished loading the account ' +
          "afterwards. This is a problem on Cal's side, not the saved password, and nothing " +
          "was imported. It usually passes on the next sync; if it keeps failing, Cal's site " +
          `is having trouble, so try again later. (${raw})`
      );
    });

    it('is only those texts, never a Cal error that merely ends the same way', () => {
      // visa-cal.js builds this one around the title of Cal's own response.
      const fromCal = 'failed to fetch transactions for card 7103. Message: x in session storage';
      expect(isCalDashboardNotLoaded('visaCal', fromCal)).toBe(false);
      expect(retryableSignInFailure('visaCal', 'generic', fromCal)).toBeUndefined();
    });

    it('is Cal only: another bank keeps its own text', () => {
      expect(
        describeScraperError('max', 'timeout', 'get init data in session storage', 'Max')
      ).toEqual({ type: 'network', message: 'get init data in session storage' });
    });

    // The rule is keyed on the library's wording. An upgrade that rewords these waits would
    // silently turn the message and the retry off, so read the installed visa-cal.js (resolved
    // from the working directory, as onezero-otp.test.ts does): its "session storage" texts
    // must be exactly the table above, and the rule must hold for each.
    it('covers every "session storage" text the installed Visa Cal scraper has', () => {
      const requireCjs = createRequire(join(process.cwd(), 'package.json'));
      const root = dirname(requireCjs.resolve('israeli-bank-scrapers/package.json'));
      const source = readFileSync(join(root, 'lib/scrapers/visa-cal.js'), 'utf8');
      const texts = [
        ...source.matchAll(/'([^'\n]*session storage)'|"([^"\n]*session storage)"/g),
      ].map((m) => m[1] ?? m[2]);
      expect([...texts].sort()).toEqual(NOT_LOADED.map(([, raw]) => raw).sort());
      for (const text of texts) expect(isCalDashboardNotLoaded('visaCal', text)).toBe(true);
    });
  });

  it('explains a required password change (the library sends no message for it)', () => {
    const { type, message } = describeScraperError('max', 'changePassword', '', 'Max');
    expect(type).toBe('auth');
    expect(message).toMatch(/^Sign-in failed — the bank requires a password change\./);
  });

  it('passes any other failure through with its own classification', () => {
    expect(
      describeScraperError('isracard', 'generic', 'HTTP 429: Block Automation', 'Isracard')
    ).toEqual({ type: 'blocked', message: 'HTTP 429: Block Automation' });
  });

  describe('a request the bank refused after sign-in (6.13.0 in-page fetch wording)', () => {
    // Built exactly as israeli-bank-scrapers 6.13.0's `assertAutomationNotBlocked`
    // (lib/helpers/fetch.js) builds it, for a fetchGetWithinPage that got a 429.
    const refused = (status: number): string =>
      `Automation detected and blocked by server. Status: ${status}, URL: ` +
      'https://digital.isracard.co.il/services/ProxyRequestHandler.ashx?reqName=DashboardMonth. ' +
      'The site is actively blocking automated access. Consider: 1) Using showBrowser:true, ' +
      '2) Adding longer delays, 3) Using residential proxies, 4) Running at different times of day';

    // Only oneZero gets a provider-specific rule, so one non-oneZero provider covers the rest.
    it('classifies it as blocked', () => {
      expect(classifyScraperError('max', 'GENERIC', refused(429))).toBe('blocked');
    });

    it('replaces the library advice with the wait advice, keeping the status but not the URL', () => {
      const { type, message } = describeScraperError(
        'isracard',
        'GENERIC',
        refused(429),
        'Isracard'
      );
      expect(type).toBe('blocked');
      expect(message).toBe(
        'The bank refused a request after sign-in (HTTP 429) — its bot protection is blocking ' +
          "this computer's internet connection, usually after several recent syncs. This is not " +
          'a password problem; nothing was imported. The block usually lifts on its own within ' +
          'a day or a few days. Then sync one Isracard account at a time with a short lookback.'
      );
    });

    it('a 200 whose body said "blocked" leaves the status out; other banks get the plain wait', () => {
      const { message } = describeScraperError('max', 'GENERIC', refused(200), 'Max');
      expect(message).toBe(
        'The bank refused a request after sign-in — its bot protection is blocking ' +
          "this computer's internet connection, usually after several recent syncs. This is not " +
          'a password problem; nothing was imported. Wait a while and try again later.'
      );
    });
  });

  describe('a login page the bank refused to serve (403/429 on navigation)', () => {
    // The exact text of an Isracard card's sync (2026-10-05): the library's `navigateTo` gives up
    // after its retries when Isracard's bot protection answers the login page with a 403.
    const ISRACARD_403 =
      'Failed to navigate to url https://digital.isracard.co.il/personalarea/Login, status code: 403';

    it('classifies it as blocked, not unknown', () => {
      expect(classifyScraperError('isracard', 'generic', ISRACARD_403)).toBe('blocked');
      expect(
        classifyScraperError(
          'max',
          'generic',
          'Failed to navigate to url https://www.max.co.il/login, status code: 429'
        )
      ).toBe('blocked');
    });

    it('explains an Isracard block in plain words: not a password, wait, then go one at a time', () => {
      const { type, message } = describeScraperError(
        'isracard',
        'generic',
        ISRACARD_403,
        'Isracard-Sam'
      );
      expect(type).toBe('blocked');
      expect(message).toMatch(/^The bank refused to open its login page \(HTTP 403\)/);
      expect(message).toContain('not a password problem');
      expect(message).toContain('one Isracard account at a time');
      expect(message).not.toContain('https://');
    });

    // Patch hunk 6's own text: the challenge page was shown but not completed before the deadline.
    it('a Cloudflare challenge that ran out of time says to tick the box next time, not to wait days', () => {
      const raw = `${ISRACARD_403} (Cloudflare challenge not completed within 600000ms)`;
      expect(classifyScraperError('isracard', 'generic', raw)).toBe('blocked');
      const { type, message } = describeScraperError('isracard', 'generic', raw, 'Isracard');
      expect(type).toBe('blocked');
      expect(message).toMatch(/^The bank's bot check \(Cloudflare\) was not completed in time/);
      expect(message).toContain('"verify you are human"');
      expect(message).toContain('not a password problem');
      expect(message).not.toContain('within a day');
      expect(message).not.toContain('https://');
    });

    it('gives Amex (same platform as Isracard) the same advice', () => {
      const raw = 'Failed to navigate to url https://he.americanexpress.co.il/x, status code: 403';
      const { type, message } = describeScraperError('amex', 'generic', raw, 'Amex');
      expect(type).toBe('blocked');
      expect(message).toContain('one Isracard account at a time');
    });

    it('still matches when the library appends text after the status code', () => {
      expect(classifyScraperError('isracard', 'generic', `${ISRACARD_403}. retrying`)).toBe(
        'blocked'
      );
      // …but a longer number that merely starts with 403 is not a 403.
      expect(classifyScraperError('isracard', 'generic', ISRACARD_403.replace('403', '4031'))).toBe(
        'unknown'
      );
    });

    it('gives a non-Isracard provider the generic advice', () => {
      const { type, message } = describeScraperError(
        'max',
        'generic',
        'Failed to navigate to url https://www.max.co.il/login, status code: 403',
        'Max'
      );
      expect(type).toBe('blocked');
      expect(message).toMatch(/^The bank refused to open its login page \(HTTP 403\)/);
      expect(message).toContain('try again later');
      expect(message).not.toContain('one Isracard account');
    });

    it('leaves other navigation statuses alone (a 404 is a site change, a 5xx an outage)', () => {
      for (const status of ['404', '500', '503']) {
        const raw = `Failed to navigate to url https://digital.isracard.co.il/x, status code: ${status}`;
        expect(describeScraperError('isracard', 'generic', raw, 'Isracard')).toEqual({
          type: 'unknown',
          message: raw,
        });
      }
    });
  });

  // An Isracard sync of 2026-12-22: both logins failed on the sign-in's first request.
  describe("Isracard's or Amex's first sign-in step refused (ValidateIdData)", () => {
    const RAW = 'unknown error during login (ValidateIdData: Header.Status -2)';

    it('says the password was never sent, what to do, and what the answer was', () => {
      expect(describeScraperError('isracard', 'GENERIC', RAW, 'Isracard-Sam')).toEqual({
        type: 'unknown',
        message:
          'Isracard stopped the sign-in at its first step (the ID and card number check), before ' +
          'the password was sent; nothing was imported. Check that you can sign in on the ' +
          "Isracard website: if you can't either, the problem is on their side. If you can, wait " +
          'a while, then retry one card. (ValidateIdData: Header.Status -2)',
      });
    });

    it('names Amex for Amex, and reads the text of an unpatched library too', () => {
      const { type, message } = describeScraperError(
        'amex',
        'GENERIC',
        'unknown error during login',
        'Amex'
      );
      expect(type).toBe('unknown');
      expect(message).toMatch(/^Amex stopped the sign-in at its first step/);
      expect(message).toMatch(/retry one card\.$/);
    });

    it("leaves another bank's text, and any longer text, as it is", () => {
      expect(describeScraperError('max', 'GENERIC', RAW, 'Max').message).toBe(RAW);
      const longer = `${RAW} and more`;
      expect(describeScraperError('isracard', 'GENERIC', longer, 'Isracard').message).toBe(longer);
    });
  });

  it('never returns an empty message', () => {
    expect(describeScraperError('max', 'general', '', 'Max').message).toBe(
      'The bank scraper failed without a message (general).'
    );
  });
});

// DECISIONS #119: a OneZero sync whose client certificate file cannot be used fails with
// the patched library's own text. Taken from the REAL loader, so a reworded library message
// turns this red instead of silently falling through to another rule.
describe('a OneZero client certificate file that is not set up', () => {
  const savedPemEnv = process.env[ONE_ZERO_CLIENT_PEM_ENV];
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ibs-cert-msg-'));
  });
  afterAll(() => {
    if (savedPemEnv === undefined) delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
    else process.env[ONE_ZERO_CLIENT_PEM_ENV] = savedPemEnv;
    rmSync(dir, { recursive: true, force: true });
  });

  /** The library's error text for a missing file at `pemPath`. */
  function loaderMessage(pemPath: string): string {
    process.env[ONE_ZERO_CLIENT_PEM_ENV] = pemPath;
    try {
      loadOneZeroClientCert();
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('the loader accepted a missing file');
  }

  it('is config (DECISIONS #122), shown exactly as the library wrote it (problem, path, docs)', () => {
    const pemPath = join(dir, 'onezero-client.pem');
    const message = loaderMessage(pemPath);
    expect(message).toContain(pemPath);
    expect(message).toContain('docs/reference/setup-and-integrations.md');
    expect(describeScraperError('oneZero', 'generic', message, 'OneZero')).toEqual({
      type: 'config',
      message,
    });
  });

  // The path is the user's own text. Each folder name here would win another rule if that rule
  // ran first: a token refresh, a block, a network flake or a password problem.
  it.each([
    ['otpLongTermToken'],
    ['HTTP 429 automation'],
    ['timed out'],
    ['network ECONNRESET'],
    ['my password'],
    ['status code 403 and a non-JSON body'],
  ])('stays config with %j in its path', (folder) => {
    const message = loaderMessage(join(dir, folder, 'onezero-client.pem'));
    expect(classifyScraperError('oneZero', 'generic', message)).toBe('config');
    expect(describeScraperError('oneZero', 'generic', message, 'OneZero').message).toBe(message);
  });
});

// Puppeteer's own refusal to launch, provoked for real: its launcher throws before it starts
// anything when the pinned Chrome is not in the cache, so an empty cache directory is enough. A
// reworded upstream message turns this red instead of falling through to `unknown`.
describe('a Chrome that Puppeteer cannot find', () => {
  const saved = {
    cache: process.env['PUPPETEER_CACHE_DIR'],
    executable: process.env['PUPPETEER_EXECUTABLE_PATH'],
  };
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ibs-no-chrome-'));
  });
  afterAll(() => {
    for (const [name, value] of [
      ['PUPPETEER_CACHE_DIR', saved.cache],
      ['PUPPETEER_EXECUTABLE_PATH', saved.executable],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function launchFailure(): Promise<string> {
    process.env['PUPPETEER_CACHE_DIR'] = dir;
    delete process.env['PUPPETEER_EXECUTABLE_PATH'];
    const puppeteer = createRequire(join(process.cwd(), 'package.json'))('puppeteer') as {
      launch: () => Promise<unknown>;
    };
    try {
      await puppeteer.launch();
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('Puppeteer launched a browser from an empty cache');
  }

  it('is config with the one command that fixes it, never the library text', async () => {
    const message = await launchFailure();
    expect(message).toContain('npx puppeteer browsers install chrome');
    expect(classifyScraperError('max', 'generic', message)).toBe('config');
    expect(describeScraperError('max', 'generic', message, 'Max')).toEqual({
      type: 'config',
      message: CHROME_NOT_INSTALLED_MESSAGE,
    });
    expect(CHROME_NOT_INSTALLED_MESSAGE).toContain('npx puppeteer browsers install chrome');
    expect(CHROME_NOT_INSTALLED_MESSAGE).not.toContain(dir);
  });

  it('is recognised by the one predicate, and the message names the one install command', async () => {
    expect(isChromeNotInstalled(await launchFailure())).toBe(true);
    expect(CHROME_INSTALL_COMMAND).toBe('npx puppeteer browsers install chrome');
    expect(CHROME_NOT_INSTALLED_MESSAGE).toContain(`\`${CHROME_INSTALL_COMMAND}\``);
  });

  it('does not claim a bank text that merely mentions Chrome', () => {
    const raw = 'Could not find the login form in Chrome (ver. 1)';
    expect(classifyScraperError('max', 'generic', raw)).toBe('unknown');
    expect(isChromeNotInstalled(raw)).toBe(false);
  });
});

describe('buildSetupFailureEvents', () => {
  it('emits one auth account-error per accountId in input order, then a terminal all-done', () => {
    const events = buildSetupFailureEvents(['acct-1', 'acct-2'], 'setup failed: bad token');

    expect(events).toEqual([
      {
        v: 1,
        accountId: 'acct-1',
        type: 'account-error',
        errorType: 'auth',
        message: 'setup failed: bad token',
      },
      {
        v: 1,
        accountId: 'acct-2',
        type: 'account-error',
        errorType: 'auth',
        message: 'setup failed: bad token',
      },
      { v: 1, accountId: '', type: 'all-done' },
    ]);
  });

  it('returns just the all-done event for an empty accountIds list', () => {
    expect(buildSetupFailureEvents([], 'setup failed')).toEqual([
      { v: 1, accountId: '', type: 'all-done' },
    ]);
  });

  it('applies an explicit errorType override to every account-error', () => {
    const events = buildSetupFailureEvents(['acct-1', 'acct-2'], 'boom', 'unknown');

    expect(events).toEqual([
      { v: 1, accountId: 'acct-1', type: 'account-error', errorType: 'unknown', message: 'boom' },
      { v: 1, accountId: 'acct-2', type: 'account-error', errorType: 'unknown', message: 'boom' },
      { v: 1, accountId: '', type: 'all-done' },
    ]);
  });

  it('carries the wire-contract version field (v: 1) on every event', () => {
    const events = buildSetupFailureEvents(['acct-1', 'acct-2'], 'boom');

    expect(events.every((e) => e.v === 1)).toBe(true);
  });

  it('uses the existing all-done accountId convention (empty string)', () => {
    const events = buildSetupFailureEvents(['acct-1'], 'boom');

    expect(events[events.length - 1]).toEqual({ v: 1, accountId: '', type: 'all-done' });
  });
});

describe('HEADLESS_PROVIDERS / INTERACTIVE_PROVIDERS registry alignment', () => {
  it('every HEADLESS_PROVIDERS and INTERACTIVE_PROVIDERS member is a known provider (CREDENTIAL_FIELDS key)', () => {
    const knownProviders = new Set(Object.keys(CREDENTIAL_FIELDS));
    const unknown = [...HEADLESS_PROVIDERS, ...INTERACTIVE_PROVIDERS].filter(
      (p) => !knownProviders.has(p)
    );

    expect(unknown).toEqual([]);
  });

  it('HEADLESS_PROVIDERS and INTERACTIVE_PROVIDERS are disjoint', () => {
    const overlap = [...HEADLESS_PROVIDERS].filter((p) => INTERACTIVE_PROVIDERS.has(p));

    expect(overlap).toEqual([]);
  });

  it('HEADLESS_PROVIDERS matches the exact current membership (accidental removal shows as a diff)', () => {
    expect([...HEADLESS_PROVIDERS].sort()).toEqual(['max', 'oneZero', 'visaCal']);
  });

  // Isracard and Amex sit behind a Cloudflare bot challenge since 2026-10 (measured
  // 2026-10-16): the user may have to tick "verify you are human" in a visible window.
  it('INTERACTIVE_PROVIDERS matches the exact current membership', () => {
    expect([...INTERACTIVE_PROVIDERS].sort()).toEqual(['amex', 'hapoalim', 'isracard']);
  });
});

describe('isWorkerChildReport (DECISIONS #84)', () => {
  it('recognises exactly the two report types, on any parsed value', () => {
    expect(isWorkerChildReport({ v: 1, type: 'child-spawned', pid: 9 })).toBe(true);
    expect(isWorkerChildReport({ v: 1, type: 'child-exited', pid: 9 })).toBe(true);
    expect(isWorkerChildReport({ v: 1, accountId: '', type: 'all-done' })).toBe(false);
    expect(isWorkerChildReport({ type: 'child' })).toBe(false);
    for (const value of [null, undefined, 'child-spawned', 7, []]) {
      expect(isWorkerChildReport(value)).toBe(false);
    }
  });
});

// DECISIONS #96: Cal once rejected a correct saved password; the worker signs in once more,
// but only when that login's last recorded attempt succeeded. DECISIONS #106 adds the Cal
// dashboard that never loaded after an accepted sign-in, under the same guard.
describe('retryableSignInFailure', () => {
  it('names a rejected Visa Cal sign-in and a Visa Cal dashboard that never loaded', () => {
    expect(retryableSignInFailure('visaCal', 'invalidPassword', '')).toBe('rejected');
    expect(retryableSignInFailure('visaCal', 'timeout', 'get init data in session storage')).toBe(
      'dashboardNotLoaded'
    );
  });

  it('names no other failure: a navigation timeout, a password change or an unknown one', () => {
    for (const [errorType, message] of [
      ['timeout', 'Navigation timeout of 30000 ms exceeded'],
      ['changePassword', ''],
      ['generic', 'Cannot read properties of undefined'],
    ] as const) {
      expect(retryableSignInFailure('visaCal', errorType, message)).toBeUndefined();
    }
  });

  it('is Visa Cal only: an Isracard, Amex, Hapoalim or Max sign-in is never repeated', () => {
    expect([...RETRY_SIGN_IN_PROVIDERS]).toEqual(['visaCal']);
    for (const provider of ['isracard', 'amex', 'hapoalim', 'max', 'oneZero']) {
      expect(retryableSignInFailure(provider, 'invalidPassword', '')).toBeUndefined();
      expect(
        retryableSignInFailure(provider, 'timeout', 'get init data in session storage')
      ).toBeUndefined();
    }
  });
});

describe('shouldRetrySignIn', () => {
  const cal = { provider: 'visaCal' } as const;

  it('retries a repeatable failure whose last attempt succeeded', () => {
    for (const failure of ['rejected', 'dashboardNotLoaded'] as const) {
      expect(shouldRetrySignIn({ ...cal, failure, lastOutcome: 'ok' })).toBe(true);
    }
  });

  it('never retries when the last attempt failed or there is no history', () => {
    for (const failure of ['rejected', 'dashboardNotLoaded'] as const) {
      expect(shouldRetrySignIn({ ...cal, failure, lastOutcome: 'error' })).toBe(false);
      expect(shouldRetrySignIn({ ...cal, failure, lastOutcome: undefined })).toBe(false);
    }
  });

  it('never retries a failure that is not repeatable', () => {
    expect(shouldRetrySignIn({ ...cal, failure: undefined, lastOutcome: 'ok' })).toBe(false);
  });

  // A second line behind `retryableSignInFailure`: a failure named for another bank (a future
  // caller of `makeSyncError`, say) is still never repeated there.
  it('is Visa Cal only, even when handed a repeatable failure', () => {
    for (const provider of ['isracard', 'amex', 'hapoalim', 'max', 'oneZero']) {
      expect(shouldRetrySignIn({ provider, failure: 'rejected', lastOutcome: 'ok' })).toBe(false);
    }
  });
});

// DECISIONS #154: the sync screen's Retry button. A person starts it, one sign-in per click; a
// failure that fails the same way again, or whose only fix is waiting, gets none.
describe('offersManualRetry', () => {
  it('offers a retry for a sign-in, network or unknown failure, and one with no type', () => {
    for (const type of ['auth', 'network', 'unknown', 'requires2FA', undefined] as const) {
      expect(offersManualRetry(type)).toBe(true);
    }
  });

  it('never for a block (waiting is the fix), a configuration error or an expired OneZero token', () => {
    for (const type of ['blocked', 'config', 'tokenExpired'] as const) {
      expect(offersManualRetry(type)).toBe(false);
    }
  });
});

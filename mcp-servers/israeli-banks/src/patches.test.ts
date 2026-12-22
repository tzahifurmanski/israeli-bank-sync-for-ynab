/**
 * Verifies that the `patch-package` patch this workspace's library dependency
 * carries (`patches/israeli-bank-scrapers+6.13.3.patch`, ten hunks) actually
 * applies and actually does something. Everywhere else in this repo
 * `israeli-bank-scrapers` is mocked out, so nothing else ever executes the
 * patched code.
 *
 * Each hunk is checked by one or both of:
 *  - a BEHAVIORAL test that exercises the patched code path directly, and
 *  - a SOURCE guard that reads the compiled `node_modules` file and asserts
 *    (via a literal regex, never a paste of observed output) the specific
 *    line the patch's diff hunk introduces is still present. This catches a
 *    library upgrade that silently drops the hunk (patch-package would still
 *    fail loudly on `npm ci` in that case — this is belt-and-suspenders).
 * A standalone case near the bottom checks that the library imports on this
 * Node version. It is a Node-compat check, not a patch guard.
 *
 * The `@puppeteer/browsers` lazy-CLI patch was retired with the 6.13.0 upgrade:
 * `@puppeteer/browsers` 2.13.2 loads yargs with a dynamic `import()` inside the
 * CLI's own method, so nothing eager is left to defer.
 *
 * `getAllMonthMoments`'s default export: the compiled file is
 * `Object.defineProperty(exports, "__esModule", { value: true }); exports.default = fn;`
 * (Babel-style CJS). Under this workspace's ts-jest ESM interop, BOTH
 * `import x from 'cjs'` and `import * as ns from 'cjs'` bind to the whole
 * `module.exports` object (`{ __esModule: true, default: fn }`) — not to `fn`
 * — so the real function sits one level deeper, at `ns.default.default`.
 * Confirmed empirically against this exact file before writing these
 * assertions (`typeof ns` was `'object'`, `Object.keys(ns)` was `['default']`,
 * `typeof ns.default` was `'object'`, `typeof ns.default.default` was
 * `'function'`).
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  beforeAll,
  afterAll,
} from '@jest/globals';
import { createRequire } from 'node:module';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import * as datesModule from 'israeli-bank-scrapers/lib/helpers/dates.js';
import { makeThrowawayClientPem } from './test-support/throwaway-client-pem.js';

// A `moment`-like return shape is all these tests need — `moment` itself is only a
// transitive dependency of `israeli-bank-scrapers` here, not one this workspace declares.
interface MonthMoment {
  format(fmt: string): string;
}
// Hand-rolled, not `import type` from the library's own `lib/helpers/dates.d.ts`: that
// file is STALE relative to the patch — it still declares `(startMoment, futureMonths?)`
// with no third `endDate` parameter, because the patch only touches the compiled `.js`.
type GetAllMonthMoments = (
  startMoment: string,
  futureMonths?: number,
  endDate?: string
) => MonthMoment[];

const getAllMonthMoments = (datesModule as unknown as { default: { default: GetAllMonthMoments } })
  .default.default;

const requireFromHere = createRequire(import.meta.url);

/** Absolute path to the root of the installed `israeli-bank-scrapers` package. */
const scrapersRoot = dirname(requireFromHere.resolve('israeli-bank-scrapers/package.json'));

/** Absolute path to a file inside the installed `israeli-bank-scrapers` package. */
function scrapersLibPath(relativePath: string): string {
  return join(scrapersRoot, relativePath);
}

/** Reads `absPath` and asserts every pattern matches — the shared read-then-match shape
 * every source guard in this file uses. */
function expectSourceMatches(absPath: string, ...patterns: RegExp[]): void {
  const source = readFileSync(absPath, 'utf8');
  for (const pattern of patterns) {
    expect(source).toMatch(pattern);
  }
}

/**
 * Runs `script` with this Node binary and returns its stdout. No explicit `stdio` needed:
 * with `encoding` set, Node's default pipe already appends a failing child's stderr to the
 * thrown error's message.
 *
 * The script gets `lib(relativePath)`, which requires a library file by its absolute path
 * under {@link scrapersRoot}. Child scripts load the library only through it, never by a
 * bare `israeli-bank-scrapers/lib/...` specifier: when a file is missing (a reversed patch
 * deletes the files it creates), Node's CJS lookup keeps walking up the directory tree and,
 * in a git worktree, finds the main checkout's patched copy (measured: the client-cert case
 * stayed green with the patch reversed). A stub on a module `lib()` returned reaches the
 * library too, because the library's own relative requires resolve to the same files.
 */
function runNode(
  script: string,
  options: { env?: Record<string, string | undefined>; cwd?: string } = {}
): string {
  const preamble = `const lib = (p) => require(require('path').join(${JSON.stringify(scrapersRoot)}, p));`;
  // The child's OneZero certificate file is whatever THIS case names, never the runner's own.
  const env: Record<string, string | undefined> = { ...process.env };
  delete env[PEM_ENV];
  for (const [name, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return execFileSync(process.execPath, ['-e', `${preamble}\n${script}`], {
    encoding: 'utf8',
    timeout: 10_000,
    env,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
}

/**
 * The variable the patched `one-zero-client-cert.js` reads for its PEM file (DECISIONS #119).
 * Spelled out, not imported: the import would resolve through the tree the way the comment
 * above warns about, and this file must go red when the patch is reversed.
 */
const PEM_ENV = 'YNAB_SYNC_ONEZERO_CLIENT_PEM';

/**
 * Child-script prelude: counts every `fs` call that names a OneZero certificate file (the path
 * in the variable, or any `onezero-client.pem`) in `global.pemTouches`. The loader uses
 * `statSync` and `readFileSync`; the rest are wrapped so another reader would show too.
 */
const PEM_TOUCH_SPY = `
  const spiedFs = require('fs');
  global.pemTouches = 0;
  const namesPem = (p) => typeof p === 'string' &&
    (p === process.env.${PEM_ENV} || p.endsWith('onezero-client.pem'));
  for (const name of ['statSync', 'lstatSync', 'readFileSync', 'openSync', 'existsSync',
      'accessSync', 'realpathSync', 'readFile', 'stat', 'open']) {
    const original = spiedFs[name];
    spiedFs[name] = function (p, ...rest) {
      if (namesPem(p)) global.pemTouches += 1;
      return original.call(this, p, ...rest);
    };
  }
  for (const name of ['readFile', 'stat', 'open']) {
    const original = spiedFs.promises[name];
    spiedFs.promises[name] = function (p, ...rest) {
      if (namesPem(p)) global.pemTouches += 1;
      return original.call(this, p, ...rest);
    };
  }
`;

/**
 * Throwaway OneZero-style PEM files (DECISIONS #119: the repository holds no real key). Made
 * once for the file: `PAIR` and `OTHER` are two fresh self-signed certificates with their keys.
 */
const PAIR = makeThrowawayClientPem();
const OTHER = makeThrowawayClientPem('another throwaway client');
let pemDir = '';
/** The path of a PEM fixture written by `beforeAll` below. */
const pemFile = (name: string): string => join(pemDir, name);

beforeAll(() => {
  // Real path: a child's cwd comes back resolved (macOS's /var is /private/var).
  pemDir = realpathSync(mkdtempSync(join(tmpdir(), 'ibs-onezero-pem-')));
  const encrypted = createPrivateKey(PAIR.keyPkcs8)
    .export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'throwaway' })
    .toString();
  // The legacy encrypted PKCS#1 shape: an RSA PRIVATE KEY block with a Proc-Type header.
  const encryptedPkcs1 = createPrivateKey(PAIR.keyPkcs1)
    .export({ type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'throwaway' })
    .toString();
  const fixtures: Record<string, string> = {
    'cert-then-rsa-key.pem': PAIR.cert + PAIR.keyPkcs1,
    'pkcs8-key-then-cert.pem': PAIR.keyPkcs8 + PAIR.cert,
    'other-pair.pem': OTHER.cert + OTHER.keyPkcs1,
    // What `openssl pkcs12 -nodes` writes: attribute lines around each block.
    'bag-attributes.pem': `Bag Attributes\n    friendlyName: mtls\n${PAIR.cert}Bag Attributes\n${PAIR.keyPkcs1}`,
    'crlf.pem': (PAIR.cert + PAIR.keyPkcs1).replace(/\n/g, '\r\n'),
    'not-pem.pem': 'this is not a certificate\n',
    'cert-only.pem': PAIR.cert,
    'key-only.pem': PAIR.keyPkcs1,
    'mismatched.pem': PAIR.cert + OTHER.keyPkcs1,
    'two-keys.pem': PAIR.cert + PAIR.keyPkcs1 + OTHER.keyPkcs8,
    'encrypted-key.pem': PAIR.cert + encrypted,
    'encrypted-pkcs1-key.pem': PAIR.cert + encryptedPkcs1,
    // A chain: the client certificate, then another (an intermediate's place), or the reverse.
    'chain-client-first.pem': PAIR.cert + OTHER.cert + PAIR.keyPkcs1,
    'chain-client-second.pem': OTHER.cert + PAIR.cert + PAIR.keyPkcs1,
    'corrupt-cert.pem':
      '-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n' +
      PAIR.keyPkcs1,
    'corrupt-key.pem':
      PAIR.cert +
      '-----BEGIN RSA ' +
      'PRIVATE KEY-----\nbm90IGEga2V5\n-----END RSA PRIVATE KEY-----\n',
    'too-large.pem': PAIR.cert + PAIR.keyPkcs1 + '#'.repeat(70 * 1024),
  };
  for (const [name, text] of Object.entries(fixtures)) writeFileSync(pemFile(name), text);
  mkdirSync(pemFile('a-directory.pem'));
  // A symlink loop: stat fails with ELOOP, an fs error that is not "missing".
  symlinkSync(pemFile('loop-b.pem'), pemFile('loop-a.pem'));
  symlinkSync(pemFile('loop-a.pem'), pemFile('loop-b.pem'));
  // The default location under a working directory: <cwd>/config/onezero-client.pem.
  mkdirSync(join(pemDir, 'project', 'config'), { recursive: true });
  writeFileSync(join(pemDir, 'project', 'config', 'onezero-client.pem'), PAIR.cert + PAIR.keyPkcs1);
});

afterAll(() => {
  rmSync(pemDir, { recursive: true, force: true });
});

// patches/israeli-bank-scrapers+6.13.3.patch, hunk 2 (base-isracard-amex.js): reads endDate
// off the scrape options.
const BASE_ISRACARD_AMEX_READS_ENDDATE = /const endDate = options\.endDate;/;
// patches/israeli-bank-scrapers+6.13.3.patch, hunk 2 (base-isracard-amex.js): threads it as
// getAllMonthMoments's 3rd argument.
const BASE_ISRACARD_AMEX_THREADS_ENDDATE =
  /\(0, _dates\.default\)\(startMoment, futureMonthsToScrape, endDate\)/;
// patches/israeli-bank-scrapers+6.13.3.patch, hunk 3 (hapoalim.js): extends the post-login
// waitForRedirect to 120s (gives the in-app 2FA flow time to finish).
const HAPOALIM_WAITS_120S_FOR_REDIRECT = /waitForRedirect\)\(this\.page, 120000\)/;
// patches/israeli-bank-scrapers+6.13.3.patch, hunk 7 (base-isracard-amex.js): the card-list
// balance fetch upstream added in 6.10.0 (#1154) is never called. The helper itself stays.
const BASE_ISRACARD_AMEX_CALLS_CARD_BALANCES = /await fetchCardBalances\(/;
// patches/israeli-bank-scrapers+6.13.3.patch, hunk 7: the patch's own replacement line, so a
// pass means the skip is ours, not upstream having dropped the feature.
const BASE_ISRACARD_AMEX_SKIPS_CARD_BALANCES = /const cardBalances = new Map\(\);/;

describe('israeli-bank-scrapers endDate patch — lib/helpers/dates.js (behavioral)', () => {
  // Fixed "today" so every case's outcome is a hardcoded literal, never observed output.
  const TODAY_ISO = '2025-12-01T10:00:00Z';

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(TODAY_ISO) });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('endDate before today caps the range at endDate’s month', () => {
    const months = getAllMonthMoments('2025-07-01', 0, '2025-10-15');
    expect(months.map((m) => m.format('YYYY-MM'))).toEqual([
      '2025-07',
      '2025-08',
      '2025-09',
      '2025-10',
    ]);
  });

  it('endDate after today caps the range at today’s month (unpatched fallback preserved)', () => {
    const months = getAllMonthMoments('2025-07-01', 0, '2026-03-01');
    expect(months.map((m) => m.format('YYYY-MM'))).toEqual([
      '2025-07',
      '2025-08',
      '2025-09',
      '2025-10',
      '2025-11',
      '2025-12',
    ]);
  });

  it('no endDate extends through today plus futureMonths (backward compat)', () => {
    const months = getAllMonthMoments('2025-07-01', 1);
    expect(months.map((m) => m.format('YYYY-MM'))).toEqual([
      '2025-07',
      '2025-08',
      '2025-09',
      '2025-10',
      '2025-11',
      '2025-12',
      '2026-01',
    ]);
  });

  it('endDate before startDate yields an empty month list', () => {
    const months = getAllMonthMoments('2025-10-01', 0, '2025-07-01');
    expect(months).toEqual([]);
  });
});

// Hapoalim's hunk is source-guard only, deliberately: its post-login redirect wait needs a
// live bank login. The Isracard/Amex hunks also get the behavioral cases below.
describe('israeli-bank-scrapers endDate patch — source guards', () => {
  it('base-isracard-amex.js threads options.endDate into getAllMonthMoments', () => {
    expectSourceMatches(
      scrapersLibPath('lib/scrapers/base-isracard-amex.js'),
      BASE_ISRACARD_AMEX_READS_ENDDATE,
      BASE_ISRACARD_AMEX_THREADS_ENDDATE
    );
  });

  it('hapoalim.js waits 120s for the post-login redirect (lets the in-app 2FA finish)', () => {
    expectSourceMatches(
      scrapersLibPath('lib/scrapers/hapoalim.js'),
      HAPOALIM_WAITS_120S_FOR_REDIRECT
    );
  });
});

/**
 * Runs the library's real Isracard `fetchData` against a fake logged-in page. Every in-page
 * fetch (`page.evaluate`) answers one card (7101) with no transactions. The scraper's
 * 2.5–3 s pause between requests (`randomDelay`) is stubbed through the module object it
 * calls. `startDate` is the 1st of the month three months back, `futureMonthsToScrape` is 0,
 * and `endDate`, when given, is the 15th of the month `endMonthsAgo` back. Prints every
 * `page.goto` URL, the month of each accounts (`DashboardMonth`) request, and the accounts.
 * It also counts how often anything touched the OneZero certificate file the variable names
 * (`PEM_TOUCH_SPY`): another provider must never read it (DECISIONS #119).
 * Each input spawns one child; later calls reuse its result.
 */
interface IsracardFetch {
  gotos: string[];
  billingMonths: string[];
  accounts: Record<string, unknown>[];
  pemTouches: number;
}
const isracardFetches = new Map<string, IsracardFetch>();
/** `withRows`: each month's card also lists the off-cycle marker rows, a monthly total and one ordinary row. */
function runIsracardFetch(endMonthsAgo?: number, withRows = false): IsracardFetch {
  const cacheKey = `${endMonthsAgo}|${withRows}`;
  const cached = isracardFetches.get(cacheKey);
  if (cached) return cached;
  const stdout = runNode(
    `
    ${PEM_TOUCH_SPY}
    const waiting = lib('lib/helpers/waiting');
    waiting.randomDelay = async () => {};
    const Isracard = lib('lib/scrapers/isracard').default;
    // The bill's date varies by month: two valid dates, one repeated, one that does not parse.
    const BILL_DATES = ['10/11/2026', '10/12/2026', 'not a date', '10/11/2026'];
    let dashboardCalls = 0;
    const today = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const TODAY_TEXT = pad(today.getDate()) + '/' + pad(today.getMonth() + 1) + '/' + today.getFullYear();
    const row = (fields) => ({ dealSumType: '0', voucherNumberRatz: '123456789', currencyId: 'ILS', dealSum: '10.00', paymentSum: '10.00', fullPurchaseDate: TODAY_TEXT, fullSupplierNameHeb: 'Shop', moreInfo: '', ...fields });
    const ROWS = ${withRows} ? [
      // An off-cycle debit marker, twice (as every month repeats it); one whose date does not parse.
      row({ dealSumType: 'T', voucherNumberRatz: '000000000', paymentSum: '2175.40', fullPurchaseDate: '15/11/26' }),
      row({ dealSumType: 'T', voucherNumberRatz: '000000000', paymentSum: '55.00', fullPurchaseDate: 'not a date' }),
      row({ dealSumType: '1', voucherNumberRatz: '000000000', paymentSum: '9999.00', fullPurchaseDate: '15/11/26' }),
      row({}),
    ] : [];
    const bodyFor = (billingDate) => JSON.stringify({
      Header: { Status: '1' },
      DashboardMonthBean: { cardsCharges: [{ cardIndex: '0', cardNumber: '7101', billingDate, billingSumSekel: 1234.5, billingSumDollar: '0', billingSumEuro: null }] },
      CardsTransactionsListBean: { Index0: { CurrentCardTransactions: [{ txnIsrael: ROWS }] } },
    });
    const gotos = [];
    const billingMonths = [];
    const page = {
      goto: async (url) => { gotos.push(url); return null; },
      url: () => 'https://digital.isracard.co.il/personalarea/dashboard',
      waitForFunction: async () => {},
      evaluate: async (fn, url) => {
        if (typeof url !== 'string') return '';
        const u = new URL(url);
        if (u.searchParams.get('reqName') === 'DashboardMonth') {
          billingMonths.push(u.searchParams.get('billingDate').slice(0, 7));
          return [bodyFor(BILL_DATES[dashboardCalls++ % BILL_DATES.length]), 200];
        }
        return [bodyFor(BILL_DATES[0]), 200];
      },
    };
    const now = new Date();
    const scraper = new Isracard({
      companyId: 'isracard',
      futureMonthsToScrape: 0,
      startDate: new Date(now.getFullYear(), now.getMonth() - 3, 1),
      ${endMonthsAgo === undefined ? '' : `endDate: new Date(now.getFullYear(), now.getMonth() - ${endMonthsAgo}, 15),`}
    });
    scraper.page = page;
    scraper.fetchData().then((r) => process.stdout.write(JSON.stringify({
      gotos, billingMonths, accounts: r.accounts, pemTouches: global.pemTouches })));
  `,
    { env: { [PEM_ENV]: pemFile('cert-then-rsa-key.pem') } }
  );
  const result = JSON.parse(stdout) as IsracardFetch;
  isracardFetches.set(cacheKey, result);
  return result;
}

describe('israeli-bank-scrapers Isracard/Amex hunks — base-isracard-amex.js (behavioral)', () => {
  it('without endDate, every month from startDate through today is fetched', () => {
    expect(runIsracardFetch().billingMonths).toHaveLength(4);
  });

  it('endDate stops the month loop at endDate’s month (hunk 2)', () => {
    const { billingMonths } = runIsracardFetch(2);
    expect(billingMonths).toHaveLength(2);
    expect(billingMonths[0]).toBe(runIsracardFetch().billingMonths[0]);
  });

  it('never opens the card-list balance page, and accounts carry no balance (hunk 7)', () => {
    const { gotos, accounts } = runIsracardFetch();
    expect(gotos).toEqual([]);
    expect(accounts).toEqual([
      {
        accountNumber: '7101',
        txns: [],
        bills: [
          expect.objectContaining({ shekel: 1234.5, dollar: '0', euro: null }),
          expect.objectContaining({ shekel: 1234.5, dollar: '0', euro: null }),
        ],
        offCycleDebits: [],
      },
    ]);
  });

  // Hunk 8: a bill repeated by several months is kept once, a different date survives, an
  // unparseable date is dropped (never a null-dated bill, never a throw); sums stay raw.
  it('keeps each card’s bill once per valid billing date, sums as the provider sent them (hunk 8)', () => {
    const { accounts } = runIsracardFetch();
    expect(accounts).toHaveLength(1);
    const bills = (accounts[0] as { bills: Record<string, unknown>[] }).bills;
    expect(bills).toHaveLength(2);
    expect(bills[0]).toMatchObject({ shekel: 1234.5, dollar: '0', euro: null });
    const dates = bills.map((bill) => bill.billingDate);
    expect(new Set(dates).size).toBe(2);
    for (const date of dates) {
      expect(new Date(String(date)).toISOString()).toBe(date);
    }
  });

  // Hunk 8: an off-cycle debit marker ('T' with voucher 000000000) is kept as data;
  // the monthly total ('1') is kept nowhere; transactions are exactly as before.
  it('keeps off-cycle debit markers once, with the raw sum, and leaves txns alone (hunk 8)', () => {
    const { accounts } = runIsracardFetch(undefined, true);
    const account = accounts[0] as {
      offCycleDebits: { date: string; shekel: unknown }[];
      txns: unknown[];
    };
    expect(account.offCycleDebits).toEqual([
      { date: new Date(2026, 10, 15).toISOString(), shekel: '2175.40' },
    ]);
    // Only the ordinary row is a transaction, once per fetched month.
    expect(account.txns).toHaveLength(4);
    expect(JSON.stringify(accounts)).not.toContain('9999.00');
  });

  it('a card with no markers has an empty offCycleDebits list (hunk 8)', () => {
    const { accounts } = runIsracardFetch();
    expect((accounts[0] as { offCycleDebits: unknown[] }).offCycleDebits).toEqual([]);
  });

  // Hunk 4 reads OneZero's certificate file lazily, at a OneZero request (DECISIONS #119).
  it("a whole Isracard fetch never touches OneZero's certificate file", () => {
    expect(runIsracardFetch().pemTouches).toBe(0);
  });
});

// patches/israeli-bank-scrapers+6.13.3.patch, hunk 8 (base-isracard-amex.js, decision 0163):
// `fetchAccounts` keeps each cardsCharges entry's bill sums, and the final account carries
// `bills`. The bill is data the dashboard request already returns: no new request.
const BASE_ISRACARD_AMEX_KEEPS_BILLS = [
  /billingSumSekel: cardCharge\.billingSumSekel/,
  /billingSumDollar: cardCharge\.billingSumDollar/,
  /billingSumEuro: cardCharge\.billingSumEuro/,
  /bills: billsByCard\.get\(accountNumber\) \?\? \[\]/,
  /offCycleDebits: offCycleByCard\.get\(accountNumber\) \?\? \[\]/,
  /txn\.dealSumType === 'T' && txn\.voucherNumberRatz === '000000000'/,
];

// Hunk 9 (visa-cal.js, decision 0163): one bill per card, from the card-level `frame` only. The
// account-level `accountGroup` total is shared by every card of the login, so it is never a bill.
const VISA_CAL_CARD_LEVEL_BILL = [
  /bills: frame\?\.nextTotalDebit != null && frame\.nextDebitDate != null && !Number\.isNaN\(new Date\(frame\.nextDebitDate\)\.getTime\(\)\) \? \[/,
  /billingDate: new Date\(frame\.nextDebitDate\)\.toISOString\(\)/,
  /shekel: frame\.nextTotalDebit, dollar: 0, euro: 0/,
];

describe('israeli-bank-scrapers bills patch — source guards (hunks 8 and 9)', () => {
  it('base-isracard-amex.js keeps the bill sums and puts bills on every account (hunk 8)', () => {
    expectSourceMatches(
      scrapersLibPath('lib/scrapers/base-isracard-amex.js'),
      ...BASE_ISRACARD_AMEX_KEEPS_BILLS
    );
  });

  it('visa-cal.js builds a bill from the card-level frame only (hunk 9)', () => {
    const path = scrapersLibPath('lib/scrapers/visa-cal.js');
    expectSourceMatches(path, ...VISA_CAL_CARD_LEVEL_BILL);
    // The account-level fallback never feeds a bill.
    expect(readFileSync(path, 'utf8')).not.toMatch(/bills:[^\n]*accountGroup/);
  });
});

/**
 * Runs the library's real Isracard `login` on a fake page whose login page loads and whose first
 * sign-in request (`ValidateIdData`) gets `body` (`null` is an empty 204). Returns what `login`
 * did and the `reqName` of every request it sent.
 */
function runIsracardLogin(body: unknown): { error?: string; result?: unknown; sent: string[] } {
  const answer = body === null ? [null, 204] : [JSON.stringify(body), 200];
  return JSON.parse(
    runNode(`
    const Isracard = lib('lib/scrapers/isracard').default;
    const sent = [];
    const page = {
      setRequestInterception: async () => {},
      on: () => {},
      setUserAgent: async () => {},
      goto: async () => ({ ok: () => true, status: () => 200, headers: () => ({}) }),
      evaluate: async (fn, url) => {
        if (typeof url !== 'string') return 'Chrome';
        sent.push(new URL(url).searchParams.get('reqName'));
        return ${JSON.stringify(answer)};
      },
    };
    const scraper = new Isracard({ companyId: 'isracard', startDate: new Date() });
    scraper.page = page;
    scraper.login({ id: '000000018', card6Digits: '710171', password: 'invented-pass' })
      .then((result) => ({ result }), (e) => ({ error: e.message }))
      .then((r) => process.stdout.write(JSON.stringify({ ...r, sent })));
  `)
  ) as { error?: string; result?: unknown; sent: string[] };
}

// patches/israeli-bank-scrapers+6.13.3.patch, hunk 10 (base-isracard-amex.js, decision 0167): the
// refused first step of the sign-in says what the answer looked like, and never quotes it.
describe('israeli-bank-scrapers Isracard/Amex first sign-in step — base-isracard-amex.js (behavioral, hunk 10)', () => {
  const failure = (answer: string): string =>
    `unknown error during login (ValidateIdData: ${answer})`;

  it.each([
    ['an empty answer', null, 'empty answer'],
    ['an answer with no Header', { other: 1 }, 'no Header'],
    ['another Header.Status', { Header: { Status: '-2' } }, 'Header.Status -2'],
    ['a missing Header.Status', { Header: {} }, 'Header.Status not a number'],
    ['no ValidateIdDataBean', { Header: { Status: '1' } }, 'no ValidateIdDataBean'],
  ])('names %s, and never sends the password', (_name, body, answer) => {
    expect(runIsracardLogin(body)).toEqual({ error: failure(answer), sent: ['ValidateIdData'] });
  });

  it("never quotes the bank's text", () => {
    const { error } = runIsracardLogin({
      Header: { Status: 'id 000000018', Message: 'card 710171' },
    });
    expect(error).toBe(failure('Header.Status not a number'));
  });

  it('a refused id or card is still INVALID_PASSWORD', () => {
    const body = { Header: { Status: '1' }, ValidateIdDataBean: { returnCode: '0' } };
    expect(runIsracardLogin(body).result).toEqual({
      success: false,
      errorType: 'INVALID_PASSWORD',
    });
  });
});

describe('israeli-bank-scrapers card-balance skip patch — source guard', () => {
  it('base-isracard-amex.js never awaits fetchCardBalances (hunk 7)', () => {
    const path = scrapersLibPath('lib/scrapers/base-isracard-amex.js');
    expect(readFileSync(path, 'utf8')).not.toMatch(BASE_ISRACARD_AMEX_CALLS_CARD_BALANCES);
    expectSourceMatches(path, BASE_ISRACARD_AMEX_SKIPS_CARD_BALANCES);
  });
});

// patches/israeli-bank-scrapers+6.13.3.patch, hunk 4 (one-zero.js): every identity-server
// POST and every graphql call carries the app's client certificate — Cloudflare's mTLS
// wall in front of identity/mobile.tfd-bank.com 403s anything without it (upstream PR #1172).
// Since ~2026-10-21 the wall also wants the app's User-Agent, its TLS fingerprint and its
// ROTATED certificate (upstream PR #1209, DECISIONS #87). Since DECISIONS #119 each
// call LOADS the pair from the user's PEM file at that moment: the patch carries none.
const ONE_ZERO_PASSES_CLIENT_CERT = /\(0, _oneZeroClientCert\.loadOneZeroClientCert\)\(\)\)/g;
const ONE_ZERO_REMOTE_CALLS = /\(0, _fetch\.(fetchPost|fetchGraphql)\)\(/g;
// A use of the headers object, not its declaration (`const ONE_ZERO_HEADERS = {`).
const ONE_ZERO_SENDS_APP_HEADERS = /\bONE_ZERO_HEADERS\b(?!\s*=)/g;
const ONE_ZERO_DECLARES_APP_HEADERS =
  /const ONE_ZERO_HEADERS = \{\s*'User-Agent': _oneZeroClientCert\.ONE_ZERO_USER_AGENT\s*\};/;
const ONE_ZERO_IDENTITY_URL_WITHOUT_TRAILING_SLASH =
  /const IDENTITY_SERVER_URL = 'https:\/\/identity\.tfd-bank\.com\/v1';/;

// Behavioral, in a child process (real Node `require`, not Jest's module registry, so the
// library's own `require("https")` is the SAME object the script patches).
describe('israeli-bank-scrapers OneZero mTLS patch — lib/helpers/fetch.js (behavioral)', () => {
  // The exact ClientHello the profile produces is pinned (as a JA4 hash, on a real socket) by
  // src/sync/onezero-tls-fingerprint.test.ts. This proves the worker's path sends the cert and
  // the profile, and pins the profile's values (ecdhCurve, for one, is not part of a JA4).
  it('fetchPost with a client certificate sends it and the Android profile via https.request', () => {
    const stdout = runNode(`
      const https = require('https');
      const { PassThrough } = require('stream');
      const { EventEmitter } = require('events');
      let seen;
      https.request = (url, options, callback) => {
        seen = { url, options };
        const response = Object.assign(new PassThrough(), { statusCode: 200 });
        const request = Object.assign(new EventEmitter(), {
          setTimeout: () => request,
          end: (body) => { callback(response); response.end('{"resultData":{"ok":true}}'); },
        });
        return request;
      };
      const { ANDROID_CONSCRYPT_TLS_OPTIONS: profile } =
        lib('lib/helpers/android-tls');
      const { fetchPost } = lib('lib/helpers/fetch');
      fetchPost('https://example.invalid/api', { a: 1 }, {}, { cert: 'CERT', key: 'KEY' })
        .then((r) => process.stdout.write(JSON.stringify({ r, seen, profile })));
    `);
    const { r, seen, profile } = JSON.parse(stdout) as {
      r: unknown;
      seen: { url: string; options: Record<string, unknown> };
      profile: Record<string, unknown>;
    };
    expect(r).toEqual({ resultData: { ok: true } });
    expect(seen.url).toBe('https://example.invalid/api');
    expect(seen.options).toMatchObject({
      ...profile,
      method: 'POST',
      cert: 'CERT',
      key: 'KEY',
      headers: { 'Content-Length': 7 },
    });
    expect(profile).toMatchObject({
      ecdhCurve: 'X25519:P-256:P-384',
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: ['http/1.1'],
      requestOCSP: true,
      // SSL_OP_TLSEXT_PADDING | SSL_OP_NO_ENCRYPT_THEN_MAC
      secureOptions: 0x10 | 0x80000,
    });
  });

  it('an mTLS request that goes quiet for 30 s rejects as a timeout, never hangs', () => {
    const stdout = runNode(`
      const https = require('https');
      const { EventEmitter } = require('events');
      let armedMs;
      https.request = () => {
        const request = Object.assign(new EventEmitter(), {
          setTimeout: (ms, onTimeout) => { armedMs = ms; request.onTimeout = onTimeout; return request; },
          destroy: (error) => request.emit('error', error),
          end: () => request.onTimeout(),
        });
        return request;
      };
      const { fetchPost } = lib('lib/helpers/fetch');
      fetchPost('https://example.invalid/api', {}, {}, { cert: 'CERT', key: 'KEY' })
        .then(() => process.stdout.write('resolved'))
        .catch((e) => process.stdout.write(JSON.stringify({ name: e.constructor.name, message: e.message, armedMs })));
    `);
    expect(JSON.parse(stdout) as unknown).toEqual({
      name: 'TimeoutError',
      message: 'request to https://example.invalid/api timed out after 30000ms of inactivity',
      armedMs: 30_000,
    });
  });

  it('a non-JSON response (Cloudflare 403 page) throws naming the status, never the body', () => {
    const stdout = runNode(`
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end('<!DOCTYPE html><title>Attention Required! | Cloudflare</title>');
      }).listen(0, '127.0.0.1', () => {
        const { fetchPost } = lib('lib/helpers/fetch');
        fetchPost('http://127.0.0.1:' + server.address().port + '/x', {})
          .then(() => process.stdout.write('resolved'))
          .catch((e) => process.stdout.write(e.message))
          .finally(() => server.close());
      });
    `);
    expect(stdout).toBe(
      'sending a request to the institute server returned with status code 403 and a non-JSON body'
    );
  });
});

describe('israeli-bank-scrapers OneZero mTLS patch — source guards', () => {
  it("one-zero.js sends the app's certificate and User-Agent on every identity/graphql call", () => {
    const oneZeroJs = scrapersLibPath('lib/scrapers/one-zero.js');
    const source = readFileSync(oneZeroJs, 'utf8');
    const calls = source.match(ONE_ZERO_REMOTE_CALLS) ?? [];
    expect(calls).toHaveLength(7);
    expect(source.match(ONE_ZERO_PASSES_CLIENT_CERT) ?? []).toHaveLength(calls.length);
    expect(source.match(ONE_ZERO_SENDS_APP_HEADERS) ?? []).toHaveLength(calls.length);
    // ...and builds identity URLs without a double slash.
    expectSourceMatches(
      oneZeroJs,
      ONE_ZERO_DECLARES_APP_HEADERS,
      ONE_ZERO_IDENTITY_URL_WITHOUT_TRAILING_SLASH
    );
  });

  // DECISIONS #119: the module that held the app's certificate and private key now
  // holds neither; they come from the user's own PEM file at run time.
  it('one-zero-client-cert.js embeds no PEM block, and still exports the app User-Agent', () => {
    const certModule = scrapersLibPath('lib/scrapers/one-zero-client-cert.js');
    expect(readFileSync(certModule, 'utf8')).not.toMatch(/-----BEGIN [A-Z0-9 ]+-----/);
    const stdout = runNode(`
      const m = lib('lib/scrapers/one-zero-client-cert');
      process.stdout.write(JSON.stringify({ ua: m.ONE_ZERO_USER_AGENT, env: m.ONE_ZERO_CLIENT_PEM_ENV,
        embedded: 'ONE_ZERO_CLIENT_CERT' in m, loader: typeof m.loadOneZeroClientCert }));
    `);
    expect(JSON.parse(stdout) as unknown).toEqual({
      ua: 'ONEZEROIL/4.7.0(564) Lokalize/0 (Android 11 ; Pixel 3) MTLS',
      env: PEM_ENV,
      embedded: false,
      loader: 'function',
    });
  });
});

// patches/israeli-bank-scrapers+6.13.3.patch, hunk 4 (one-zero-client-cert.js),
// DECISIONS #119: `loadOneZeroClientCert()` reads ONE PEM file holding the certificate and the
// key (either order; `RSA PRIVATE KEY` or `PRIVATE KEY`), from the absolute path in
// YNAB_SYNC_ONEZERO_CLIENT_PEM, else <cwd>/config/onezero-client.pem. Anything else is one
// OneZeroClientCertError naming the problem and the path, never the file's content.
interface CertLoad {
  ok: boolean;
  cert?: string;
  key?: string;
  name?: string;
  code?: string;
  problem?: string;
  pemPath?: string;
  message?: string;
}

/** Runs `loadOneZeroClientCert()` once in a child with `pemPath` in the variable (or `cwd`). */
function runCertLoad(pemPath: string | undefined, cwd?: string): CertLoad {
  const stdout = runNode(
    `
    const m = lib('lib/scrapers/one-zero-client-cert');
    try {
      const { cert, key } = m.loadOneZeroClientCert();
      process.stdout.write(JSON.stringify({ ok: true, cert, key }));
    } catch (e) {
      process.stdout.write(JSON.stringify({ ok: false, name: e.name, code: e.code,
        problem: e.problem, pemPath: e.pemPath, message: e.message }));
    }
  `,
    { env: { [PEM_ENV]: pemPath }, ...(cwd !== undefined ? { cwd } : {}) }
  );
  return JSON.parse(stdout) as CertLoad;
}

/**
 * The two texts padded to one byte length, with a comment line before the blocks (the loader
 * reads only the blocks): two fresh RSA keys rarely encode to the same length.
 */
function sameLength(a: string, b: string): [string, string] {
  const pad = (text: string, by: number): string =>
    by === 0 ? text : by === 1 ? `\n${text}` : `${'#'.repeat(by - 1)}\n${text}`;
  const diff = Buffer.byteLength(a) - Buffer.byteLength(b);
  return diff >= 0 ? [a, pad(b, diff)] : [pad(a, -diff), b];
}

/** Every base64 line of a PEM text: none may ever appear in an error. */
const bodyLines = (pem: string): string[] =>
  pem.split('\n').filter((line) => line !== '' && !line.startsWith('-----'));

describe('israeli-bank-scrapers OneZero client certificate file — one-zero-client-cert.js (behavioral)', () => {
  it.each<[string, string, 'keyPkcs1' | 'keyPkcs8']>([
    ['the certificate then an RSA PRIVATE KEY', 'cert-then-rsa-key.pem', 'keyPkcs1'],
    ['a PRIVATE KEY (PKCS#8) then the certificate', 'pkcs8-key-then-cert.pem', 'keyPkcs8'],
    ['attribute lines around the blocks (openssl pkcs12 output)', 'bag-attributes.pem', 'keyPkcs1'],
    ['CRLF line endings', 'crlf.pem', 'keyPkcs1'],
  ])('loads %s, as exactly its two blocks', (_name, file, keyField) => {
    expect(runCertLoad(pemFile(file))).toEqual({ ok: true, cert: PAIR.cert, key: PAIR[keyField] });
  });

  // Node sends the first certificate as the client's own and the rest as its chain, so the order
  // in the file is the order sent; nothing is reordered.
  it('loads a chain with the client certificate first, in the order of the file', () => {
    expect(runCertLoad(pemFile('chain-client-first.pem'))).toEqual({
      ok: true,
      cert: PAIR.cert + OTHER.cert,
      key: PAIR.keyPkcs1,
    });
  });

  it('without the variable, reads config/onezero-client.pem under the working directory', () => {
    expect(runCertLoad(undefined, join(pemDir, 'project'))).toEqual({
      ok: true,
      cert: PAIR.cert,
      key: PAIR.keyPkcs1,
    });
    expect(runCertLoad(undefined, pemDir)).toMatchObject({
      ok: false,
      problem: 'the file is missing',
      pemPath: join(pemDir, 'config', 'onezero-client.pem'),
    });
  });

  it.each<[string, string, string]>([
    ['a missing file', 'nowhere.pem', 'the file is missing'],
    ['a path under a file', 'cert-only.pem/inner.pem', 'the file is missing'],
    ['a directory', 'a-directory.pem', 'that path is not a file'],
    ['a file stat cannot follow', 'loop-a.pem', 'the file cannot be read (ELOOP)'],
    ['a file far too large', 'too-large.pem', 'the file is too large to be a certificate file'],
    ['text with no PEM block', 'not-pem.pem', 'the file has no CERTIFICATE block'],
    ['a key with no certificate', 'key-only.pem', 'the file has no CERTIFICATE block'],
    [
      'a certificate with no key',
      'cert-only.pem',
      'the file has no private key block (RSA PRIVATE KEY or PRIVATE KEY)',
    ],
    ['two keys', 'two-keys.pem', 'the file has more than one private key block'],
    [
      'an encrypted key',
      'encrypted-key.pem',
      'its private key is encrypted, and the file needs it unencrypted',
    ],
    [
      'an encrypted RSA PRIVATE KEY (Proc-Type: 4,ENCRYPTED)',
      'encrypted-pkcs1-key.pem',
      'its private key is encrypted, and the file needs it unencrypted',
    ],
    [
      "another certificate's key",
      'mismatched.pem',
      'its private key does not belong to its certificate',
    ],
    [
      'a chain whose client certificate is not first',
      'chain-client-second.pem',
      'its private key belongs to a later CERTIFICATE block: put the client certificate first',
    ],
    [
      'a corrupt certificate block',
      'corrupt-cert.pem',
      'its CERTIFICATE block is not a valid certificate',
    ],
    ['a corrupt key block', 'corrupt-key.pem', 'its private key block is not a valid private key'],
  ])('%s is one readable OneZeroClientCertError naming the path', (_name, file, problem) => {
    const pemPath = pemFile(file);
    const load = runCertLoad(pemPath);
    expect(load).toMatchObject({
      ok: false,
      name: 'OneZeroClientCertError',
      code: 'ONEZERO_CLIENT_CERT',
      problem,
      pemPath,
    });
    expect(load.message).toBe(
      `OneZero client certificate is not set up: ${problem}. Put the OneZero app's client ` +
        `certificate and its private key, as one PEM file, at ${pemPath} (or set ${PEM_ENV} to ` +
        'the absolute path of that file). See docs/reference/setup-and-integrations.md, section ' +
        '"OneZero client certificate".'
    );
    const secrets = [PAIR.cert, PAIR.keyPkcs1, OTHER.keyPkcs1, OTHER.keyPkcs8].flatMap(bodyLines);
    for (const line of secrets) expect(load.message).not.toContain(line);
  });

  it('refuses a relative path in the variable instead of guessing a directory', () => {
    expect(runCertLoad('config/onezero-client.pem', join(pemDir, 'project'))).toMatchObject({
      ok: false,
      problem: `${PEM_ENV} is not an absolute path`,
      pemPath: 'config/onezero-client.pem',
    });
  });

  it('parses an unchanged file once, and a replaced one again (a new certificate needs no restart)', () => {
    const live = pemFile('live.pem');
    writeFileSync(live, PAIR.cert + PAIR.keyPkcs1);
    const stdout = runNode(
      `
      const fs = require('fs');
      const m = lib('lib/scrapers/one-zero-client-cert');
      const target = process.env.${PEM_ENV};
      const first = m.loadOneZeroClientCert();
      const again = m.loadOneZeroClientCert();
      fs.writeFileSync(target, ${JSON.stringify(OTHER.cert + OTHER.keyPkcs1)});
      const replaced = m.loadOneZeroClientCert();
      fs.writeFileSync(target, 'broken');
      let broken = '';
      try { m.loadOneZeroClientCert(); } catch (e) { broken = e.problem; }
      process.stdout.write(JSON.stringify({ same: first === again,
        replacedIsOther: replaced.cert === ${JSON.stringify(OTHER.cert)}, broken }));
    `,
      { env: { [PEM_ENV]: live } }
    );
    expect(JSON.parse(stdout) as unknown).toEqual({
      same: true,
      replacedIsOther: true,
      broken: 'the file has no CERTIFICATE block',
    });
  });

  // `cp -p`, `tar -x` and `touch -r` keep a file's mtime; written in place it keeps its inode,
  // and two RSA-2048 files padded to one length keep its size. None of that may hide the change.
  it('re-reads a file rewritten in place with another pair of the same size and mtime', () => {
    const [before, after] = sameLength(PAIR.cert + PAIR.keyPkcs1, OTHER.cert + OTHER.keyPkcs1);
    const live = pemFile('rewritten.pem');
    writeFileSync(live, before);
    const stdout = runNode(
      `
      const fs = require('fs');
      const m = lib('lib/scrapers/one-zero-client-cert');
      const target = process.env.${PEM_ENV};
      const stamp = new Date('2026-01-02T03:04:05Z');
      fs.utimesSync(target, stamp, stamp);
      const shape = () => { const s = fs.statSync(target); return [s.size, s.mtimeMs, s.ino].join(); };
      const shapeBefore = shape();
      const a = m.loadOneZeroClientCert();
      fs.writeFileSync(target, ${JSON.stringify(after)});
      fs.utimesSync(target, stamp, stamp);
      const b = m.loadOneZeroClientCert();
      process.stdout.write(JSON.stringify({ sameShape: shape() === shapeBefore,
        a: a.cert === ${JSON.stringify(PAIR.cert)}, b: b.cert === ${JSON.stringify(OTHER.cert)} }));
    `,
      { env: { [PEM_ENV]: live } }
    );
    expect(JSON.parse(stdout) as unknown).toEqual({ sameShape: true, a: true, b: true });
  });

  it('switching the variable to another file of the same size and mtime loads that file', () => {
    const [first, second] = sameLength(PAIR.cert + PAIR.keyPkcs1, OTHER.cert + OTHER.keyPkcs1);
    const files = [pemFile('switch-a.pem'), pemFile('switch-b.pem')];
    writeFileSync(files[0] ?? '', first);
    writeFileSync(files[1] ?? '', second);
    const stdout = runNode(
      `
      const fs = require('fs');
      const m = lib('lib/scrapers/one-zero-client-cert');
      const [fileA, fileB] = ${JSON.stringify(files)};
      const stamp = new Date('2026-01-02T03:04:05Z');
      for (const f of [fileA, fileB]) fs.utimesSync(f, stamp, stamp);
      process.env.${PEM_ENV} = fileA;
      const a = m.loadOneZeroClientCert();
      process.env.${PEM_ENV} = fileB;
      const b = m.loadOneZeroClientCert();
      process.stdout.write(JSON.stringify({ a: a.cert === ${JSON.stringify(PAIR.cert)},
        b: b.cert === ${JSON.stringify(OTHER.cert)} }));
    `
    );
    expect(JSON.parse(stdout) as unknown).toEqual({ a: true, b: true });
  });

  it('loading the library, and building a OneZero scraper, reads no certificate file', () => {
    const stdout = runNode(
      `
      ${PEM_TOUCH_SPY}
      lib('lib/index');
      const OneZero = lib('lib/scrapers/one-zero').default;
      new OneZero({ companyId: 'oneZero', startDate: new Date() });
      process.stdout.write(String(global.pemTouches));
    `,
      { env: { [PEM_ENV]: pemFile('cert-then-rsa-key.pem') } }
    );
    expect(stdout).toBe('0');
  });
});

// patches/israeli-bank-scrapers+6.13.3.patch, hunk 4 (one-zero.js login()), ported from
// upstream PR #1209 (head 5af6496), DECISIONS #94: `/getIdToken` spends the single-use OTP
// token, but the `idToken` it returns lives ~10 years and the real app reuses it. A JWT whose
// payload says `tokenType: 'idToken'`, passed as `otpLongTermToken`, skips `/getIdToken` and
// goes straight to `/sessions/token`; identity-API refusals become ScraperLoginResults
// (`mapIdentityError`) instead of a "Cannot read properties of undefined" TypeError.
const jwtPart = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');
const SAVED_ID_TOKEN = `${jwtPart({ alg: 'RS256' })}.${jwtPart({ tokenType: 'idToken', exp: 2_078_360_000 })}.c2ln`;
const FRESH_ID_TOKEN = `${jwtPart({ alg: 'RS256' })}.${jwtPart({ tokenType: 'idToken', n: 2 })}.c2ln`;
const OTP_JWT = `${jwtPart({ alg: 'RS256' })}.${jwtPart({ tokenType: 'otpToken' })}.c2ln`;

/**
 * Runs the library's real `OneZeroScraper.login` with `otpLongTermToken: stored` against a
 * stubbed `fetchPost` that answers each identity path from `answers` (a missing path throws).
 * Prints the login result, every call's path and body, and the client certificate each call
 * was given (`certs`), with the throwaway `cert-then-rsa-key.pem` as the certificate file.
 */
function runOneZeroLogin(
  stored: string,
  answers: Record<string, unknown>
): {
  result: Record<string, unknown>;
  calls: { path: string; body: Record<string, string> }[];
  certs: unknown[];
} {
  const stdout = runNode(
    `
    const fetchModule = lib('lib/helpers/fetch');
    const answers = ${JSON.stringify(answers)};
    const calls = [];
    const certs = [];
    fetchModule.fetchPost = async (url, body, _headers, clientCert) => {
      const path = new URL(url).pathname.replace('/v1', '');
      calls.push({ path, body });
      certs.push(clientCert);
      if (!(path in answers)) throw new Error('unexpected call to ' + path);
      return answers[path];
    };
    const OneZero = lib('lib/scrapers/one-zero').default;
    const scraper = new OneZero({ companyId: 'oneZero', startDate: new Date() });
    scraper
      .login({ email: 'e@example.com', password: 'pw', otpLongTermToken: ${JSON.stringify(stored)} })
      .then((result) => process.stdout.write(JSON.stringify({ result, calls, certs })));
  `,
    { env: { [PEM_ENV]: pemFile('cert-then-rsa-key.pem') } }
  );
  return JSON.parse(stdout) as ReturnType<typeof runOneZeroLogin>;
}

/**
 * Runs the real `OneZeroScraper.scrape` (the base class turns a thrown login into a result) with
 * `pemPath` as the certificate file and every identity/graphql call stubbed to count itself.
 */
function runOneZeroScrape(pemPath: string): {
  result: Record<string, unknown>;
  calls: number;
  pemTouches: number;
} {
  const stdout = runNode(
    `
    ${PEM_TOUCH_SPY}
    const fetchModule = lib('lib/helpers/fetch');
    let calls = 0;
    fetchModule.fetchPost = async () => { calls += 1; throw new Error('no request in this test'); };
    fetchModule.fetchGraphql = async () => { calls += 1; throw new Error('no request in this test'); };
    const OneZero = lib('lib/scrapers/one-zero').default;
    const scraper = new OneZero({ companyId: 'oneZero', startDate: new Date() });
    scraper
      .scrape({ email: 'e@example.com', password: 'pw', otpLongTermToken: ${JSON.stringify(SAVED_ID_TOKEN)} })
      .then((result) => process.stdout.write(JSON.stringify({ result, calls, pemTouches: global.pemTouches })));
  `,
    { env: { [PEM_ENV]: pemPath } }
  );
  return JSON.parse(stdout) as ReturnType<typeof runOneZeroScrape>;
}

const SESSION_OK = { resultData: { accessToken: 'access-1', refreshToken: 'r' } };

describe('israeli-bank-scrapers OneZero mTLS patch — the certificate file at login (behavioral)', () => {
  it("every identity call carries the pair from the user's PEM file", () => {
    const { certs } = runOneZeroLogin('opaque-otp-token', {
      '/getIdToken': { resultData: { idToken: FRESH_ID_TOKEN } },
      '/sessions/token': SESSION_OK,
    });
    expect(certs).toEqual([
      { cert: PAIR.cert, key: PAIR.keyPkcs1 },
      { cert: PAIR.cert, key: PAIR.keyPkcs1 },
    ]);
  });

  it('a missing file fails the sign-in with its one readable error, before any request', () => {
    const pemPath = pemFile('nowhere.pem');
    const { result, calls, pemTouches } = runOneZeroScrape(pemPath);
    expect(result).toEqual({
      success: false,
      errorType: 'GENERIC',
      errorMessage: expect.stringMatching(
        /^OneZero client certificate is not set up: the file is missing\. /
      ),
    });
    expect(String(result.errorMessage)).toContain(pemPath);
    expect(calls).toBe(0);
    expect(pemTouches).toBeGreaterThan(0); // the spy sees the loader: its 0s above are real
  });
});

describe('israeli-bank-scrapers OneZero idToken patch — one-zero.js login() (behavioral)', () => {
  it('a saved idToken skips /getIdToken: one /sessions/token mint, no phone call', () => {
    const { result, calls } = runOneZeroLogin(SAVED_ID_TOKEN, { '/sessions/token': SESSION_OK });
    expect(calls).toEqual([
      { path: '/sessions/token', body: { idToken: SAVED_ID_TOKEN, pass: 'pw' } },
    ]);
    expect(result).toEqual({ success: true, persistentOtpToken: SAVED_ID_TOKEN });
  });

  it('a legacy OTP token still goes through /getIdToken, and the idToken is what persists', () => {
    const { result, calls } = runOneZeroLogin('opaque-otp-token', {
      '/getIdToken': { resultData: { idToken: FRESH_ID_TOKEN } },
      '/sessions/token': SESSION_OK,
    });
    expect(calls).toEqual([
      {
        path: '/getIdToken',
        body: { otpSmsToken: 'opaque-otp-token', email: 'e@example.com', pass: 'pw', pinCode: '' },
      },
      { path: '/sessions/token', body: { idToken: FRESH_ID_TOKEN, pass: 'pw' } },
    ]);
    expect(result).toEqual({ success: true, persistentOtpToken: FRESH_ID_TOKEN });
  });

  it('a JWT of another tokenType is not reused: it goes through /getIdToken', () => {
    const { calls } = runOneZeroLogin(OTP_JWT, {
      '/getIdToken': { resultData: { idToken: FRESH_ID_TOKEN } },
      '/sessions/token': SESSION_OK,
    });
    expect(calls.map((c) => c.path)).toEqual(['/getIdToken', '/sessions/token']);
  });

  it.each(['ErrorInvalidToken', 'ErrorIdTokenRevoke'])(
    'a saved idToken refused with %s reads as needing a new code',
    (type) => {
      const { result } = runOneZeroLogin(SAVED_ID_TOKEN, {
        '/sessions/token': { errorResponse: { type } },
      });
      expect(result).toEqual({
        success: false,
        errorType: 'TWO_FACTOR_RETRIEVER_MISSING',
        errorMessage:
          'Saved OneZero authentication token expired or was revoked; SMS OTP verification is required',
      });
    }
  );

  // Measured 2026-11-14 (probe --otp): the real OTP token IS a JWT, `tokenType: 'otpToken'`,
  // so a spent one takes mapIdentityError's saved-JWT branch.
  it('a spent OTP-token JWT (the real shape) at /getIdToken reads as needing a new code', () => {
    const { result, calls } = runOneZeroLogin(OTP_JWT, {
      '/getIdToken': { errorResponse: { type: 'ErrorInvalidToken' } },
    });
    expect(calls.map((c) => c.path)).toEqual(['/getIdToken']);
    expect(result).toEqual({
      success: false,
      errorType: 'TWO_FACTOR_RETRIEVER_MISSING',
      errorMessage:
        'Saved OneZero authentication token expired or was revoked; SMS OTP verification is required',
    });
  });

  // Only a refused TOKEN means "get a new code": any other refusal of a saved JWT is a sign-in
  // failure carrying the bare type (or a fixed text when OneZero sends none).
  it.each([
    [{ errorResponse: { type: 'ErrorInvalidPassword' } }, 'ErrorInvalidPassword'],
    [{}, 'OneZero authentication failed'],
  ])(
    'an OTP-token JWT refused at /getIdToken with %j is INVALID_PASSWORD',
    (answer, errorMessage) => {
      const { result } = runOneZeroLogin(OTP_JWT, { '/getIdToken': answer });
      expect(result).toEqual({ success: false, errorType: 'INVALID_PASSWORD', errorMessage });
    }
  );

  it('a spent opaque OTP token at /getIdToken fails with the code-shaped type, not a TypeError', () => {
    const { result, calls } = runOneZeroLogin('opaque-otp-token', {
      '/getIdToken': { errorResponse: { type: 'ErrorInvalidToken' } },
    });
    expect(calls.map((c) => c.path)).toEqual(['/getIdToken']);
    expect(result).toEqual({
      success: false,
      errorType: 'INVALID_PASSWORD',
      errorMessage: 'ErrorInvalidToken',
    });
  });

  it.each([
    ['ErrorPassLocked', 'ACCOUNT_BLOCKED'],
    ['ErrorMaxRetryReached', 'ACCOUNT_BLOCKED'],
    ['ErrorForceChangePass', 'CHANGE_PASSWORD'],
  ])('%s maps to %s', (type, errorType) => {
    const { result } = runOneZeroLogin(SAVED_ID_TOKEN, {
      '/sessions/token': { errorResponse: { type } },
    });
    expect(result).toEqual({ success: false, errorType, errorMessage: type });
  });
});

// patches/israeli-bank-scrapers+6.13.3.patch, hunk 5 (visa-cal.js): a wrong password makes Cal
// answer the login POST with 400 and move the login iframe to an Angular error route that
// carries the server's message — the page itself never navigates. Unpatched, `postAction`
// rethrew puppeteer's "Navigation timeout of 30000 ms exceeded" and the library never
// reached its invalid-password check. The frame URL below is the one a live Visa-Alex login
// produced on 2026-09-28 (the `error=` value is "שם המשתמש או הסיסמה שהוזנו שגויים").
const CAL_LOGIN_ERROR_FRAME_URL =
  'https://connect.cal-online.co.il/error;headers=%5Bobject%20Object%5D;status=400;statusText=OK;' +
  'url=https:%2F%2Fconnect.cal-online.co.il%2Fcol-rest%2Fcalconnect%2Fauthentication%2Flogin;ok=false;' +
  'name=HttpErrorResponse;message=Http%20failure%20response%20for%20https:%2F%2Fconnect.cal-online.co.il' +
  '%2Fcol-rest%2Fcalconnect%2Fauthentication%2Flogin:%20400%20OK;error=%D7%A9%D7%9D%20%D7%94%D7%9E%D7%A9' +
  '%D7%AA%D7%9E%D7%A9%20%D7%90%D7%95%20%D7%94%D7%A1%D7%99%D7%A1%D7%9E%D7%94%20%D7%A9%D7%94%D7%95%D7%96' +
  '%D7%A0%D7%95%20%D7%A9%D7%92%D7%95%D7%99%D7%99%D7%9D';

/**
 * Runs VisaCalScraper's real `postAction` and then its `possibleResults` in the base class's
 * order (first match wins, else UNKNOWN_ERROR) against a fake page whose navigation times out
 * and whose only `connect` frame sits at `loginFrameUrl`. Prints `{ postAction, loginResult }`.
 */
function runCalLogin(loginFrameUrl: string): { postAction: string; loginResult: string } {
  const stdout = runNode(`
    const VisaCal = lib('lib/scrapers/visa-cal').default;
    // frame.$ is the only DOM call reached: no selector matches, so pageEval never runs.
    const frame = { url: () => ${JSON.stringify(loginFrameUrl)}, $: async () => null };
    const page = {
      url: () => 'https://www.cal-online.co.il/#',
      frames: () => [{ url: () => 'https://www.cal-online.co.il/#' }, frame],
      waitForRequest: () => Promise.reject(new Error('no SSO request')),
      waitForNavigation: () => Promise.reject(new Error('Navigation timeout of 30000 ms exceeded')),
    };
    const scraper = new VisaCal({ companyId: 'visaCal', startDate: new Date() });
    scraper.page = page;
    const options = scraper.getLoginOptions({ username: 'u', password: 'p' });
    (async () => {
      const postAction = await options.postAction().then(() => 'resolved', (e) => e.message);
      // Mirrors base-scraper-with-browser.js's unexported getKeyByValue (Cal has no string conditions).
      let loginResult = 'UNKNOWN_ERROR';
      outer: for (const [key, conditions] of Object.entries(options.possibleResults)) {
        for (const c of conditions) {
          const hit = c instanceof RegExp ? c.test(page.url()) : await c({ page, value: page.url() });
          if (hit) { loginResult = key; break outer; }
        }
      }
      // exit explicitly: the library's waitUntil leaves its 10 s timeout timers pending.
      process.stdout.write(JSON.stringify({ postAction, loginResult }), () => process.exit(0));
    })();
  `);
  return JSON.parse(stdout) as { postAction: string; loginResult: string };
}

describe('israeli-bank-scrapers Visa Cal invalid-password patch — visa-cal.js (behavioral)', () => {
  it('a wrong password (login frame on the error route) resolves to INVALID_PASSWORD, not a navigation timeout', () => {
    expect(runCalLogin(CAL_LOGIN_ERROR_FRAME_URL)).toEqual({
      postAction: 'resolved',
      loginResult: 'INVALID_PASSWORD',
    });
  });

  it('a Cal error route with a DIFFERENT message still surfaces the original timeout', () => {
    const otherError = CAL_LOGIN_ERROR_FRAME_URL.replace(/;error=.*$/, ';error=Server%20error');
    expect(runCalLogin(otherError)).toEqual({
      postAction: 'Navigation timeout of 30000 ms exceeded',
      loginResult: 'UNKNOWN_ERROR',
    });
  });

  it('a login frame still on the login form keeps the original timeout (nothing is guessed)', () => {
    expect(runCalLogin('https://connect.cal-online.co.il/index.html#/login')).toEqual({
      postAction: 'Navigation timeout of 30000 ms exceeded',
      loginResult: 'UNKNOWN_ERROR',
    });
  });
});

/**
 * Hunk 9: runs the patched `fetchCardData` for card 7101 against a stubbed frames response (no
 * network) and returns the card's `bills`. `frames` is the provider's `result` object.
 */
function runCalCard(frames: object): { bills: unknown; accountNumber: string; txns: unknown[] } {
  const stdout = runNode(`
    const fetchLib = lib('lib/helpers/fetch');
    const frames = ${JSON.stringify(frames)};
    fetchLib.fetchPost = async (url, body) => {
      if (body.cardsForFrameData) return { statusCode: 1, result: frames };
      if (body.month) return { statusCode: 1, result: { bankAccounts: [] } };
      return { statusCode: 96 };
    };
    const VisaCal = lib('lib/scrapers/visa-cal').default;
    const scraper = new VisaCal({ companyId: 'visaCal', startDate: new Date() });
    const start = require('moment')();
    scraper.fetchCardData({ cardUniqueId: 'card-1', last4Digits: '7101' }, start, start.toDate(), 0, 'auth', 'site')
      .then((r) => process.stdout.write(JSON.stringify(r), () => process.exit(0)));
  `);
  return JSON.parse(stdout) as { bills: unknown; accountNumber: string; txns: unknown[] };
}
const runCalCardBills = (frames: object): unknown => runCalCard(frames).bills;

describe('israeli-bank-scrapers Visa Cal card-level bill patch — visa-cal.js (behavioral, hunk 9)', () => {
  const CARD_FRAME = {
    cardUniqueId: 'card-1',
    nextTotalDebit: 321.5,
    nextDebitDate: '2026-12-10',
  };

  it('a card-level frame gives one bill: its debit date and raw total, no dollar or euro', () => {
    const bills = runCalCardBills({
      calIssuedCards: { cardLevelFrames: [CARD_FRAME], nextTotalDebitDateForAccount: '2026-12-10' },
    });
    expect(bills).toEqual([
      { billingDate: new Date('2026-12-10').toISOString(), shekel: 321.5, dollar: 0, euro: 0 },
    ]);
  });

  it('no card-level frame (only the shared account total) gives no bill, never the account total', () => {
    const bills = runCalCardBills({
      calIssuedCards: {
        cardLevelFrames: [
          { cardUniqueId: 'another-card', nextTotalDebit: 99, nextDebitDate: '2026-12-10' },
        ],
        nextTotalDebitForAccount: 999,
        nextTotalDebitDateForAccount: '2026-12-10',
      },
    });
    expect(bills).toEqual([]);
  });

  it('an unparseable debit date gives no bill, and the card still comes back with its rows', () => {
    const card = runCalCard({
      calIssuedCards: {
        cardLevelFrames: [
          { cardUniqueId: 'card-1', nextTotalDebit: 5, nextDebitDate: 'not a date' },
        ],
      },
    });
    expect(card.bills).toEqual([]);
    expect(card.accountNumber).toBe('7101');
    expect(card.txns).toEqual([]);
  });

  it('a card-level frame with no debit date gives no bill', () => {
    const bills = runCalCardBills({
      calIssuedCards: { cardLevelFrames: [{ cardUniqueId: 'card-1', nextTotalDebit: 5 }] },
    });
    expect(bills).toEqual([]);
  });
});

describe('israeli-bank-scrapers import smoke — Node compatibility', () => {
  // Stays green with the patch reversed (see the file header). It replaced CI's separate
  // "imports on this Node" step, which ran the same line.
  it('import() resolves on this Node version', () => {
    const stdout = runNode("import('israeli-bank-scrapers').then(() => console.log('import ok'))");
    expect(stdout.trim()).toBe('import ok');
  });
});

// patches/israeli-bank-scrapers+6.13.3.patch, hunk 6 (base-scraper-with-browser.js): a
// Cloudflare bot challenge answers the FIRST request with a 403 whose `cf-mitigated` header is
// `challenge`, then reloads the page once the challenge clears (by itself, or after the user
// ticks "verify you are human" in a visible window). 6.7.1's `navigateTo` threw on that first
// 403 and closed the browser before either could happen (Isracard, measured 2026-10-16).
const NAVIGATE_TO_WAITS_FOR_CLOUDFLARE_CHALLENGE = /waitForCloudflareChallenge\(/;
const CLOUDFLARE_CHALLENGE_HEADER = /\['cf-mitigated'\] === 'challenge'/;
// The give-up suffix is what `src/sync/sync-events.ts`'s `CHALLENGE_UNFINISHED` matches to replace
// the "wait a day" advice; pinning it here keeps the two sides of that contract together.
const CLOUDFLARE_CHALLENGE_GIVE_UP_SUFFIX =
  /\(Cloudflare challenge not completed within \$\{timeoutMs\}ms\)/;

const NAVIGATE_URL = 'https://bank.example/login';
const NAVIGATION_403 = `Failed to navigate to url ${NAVIGATE_URL}, status code: 403`;

/**
 * Runs `navigateTo` against a fake puppeteer page: `goto` answers `first`, then each
 * `waitForNavigation` call shifts the next entry off `then` (a function entry is called and its
 * rejection propagated). Returns how it ended and how many times it waited.
 */
function runNavigateTo(
  first: string,
  then: string[],
  options = '{}'
): { outcome: string; waits: number } {
  const stdout = runNode(`
    const { BaseScraperWithBrowser } =
      lib('lib/scrapers/base-scraper-with-browser');
    const res = (status, headers = {}) => ({ ok: () => status >= 200 && status < 300,
      status: () => status, headers: () => headers });
    const CHALLENGE = res(403, { 'cf-mitigated': 'challenge' });
    const OK = res(200);
    const PLAIN_403 = res(403);
    const rejectWith = (name, message) => () =>
      new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error(message), { name })), 20));
    const then = [${then.join(', ')}];
    let waits = 0;
    const scraper = new BaseScraperWithBrowser({ companyId: 'test', startDate: new Date(), ...${options} });
    scraper.page = {
      goto: async () => ${first},
      waitForNavigation: async () => { waits += 1; const next = then.shift();
        return typeof next === 'function' ? next() : next; },
    };
    scraper.navigateTo('${NAVIGATE_URL}')
      .then(() => process.stdout.write(JSON.stringify({ outcome: 'resolved', waits })))
      .catch((e) => process.stdout.write(JSON.stringify({ outcome: e.message, waits })));
  `);
  return JSON.parse(stdout) as { outcome: string; waits: number };
}

describe('israeli-bank-scrapers Cloudflare challenge patch — base-scraper-with-browser.js (behavioral)', () => {
  it('a 403 marked cf-mitigated: challenge is waited out, and the reload that follows is accepted', () => {
    expect(runNavigateTo('CHALLENGE', ['OK'])).toEqual({ outcome: 'resolved', waits: 1 });
  });

  it('keeps waiting through a second challenge page until the reload is ok', () => {
    expect(runNavigateTo('CHALLENGE', ['CHALLENGE', 'OK'])).toEqual({
      outcome: 'resolved',
      waits: 2,
    });
  });

  it('gives up with the navigation error text when the challenge is not completed in time', () => {
    const timesOut = `rejectWith('TimeoutError', 'Navigation timeout of 30 ms exceeded')`;
    expect(runNavigateTo('CHALLENGE', [timesOut], '{ timeout: 30 }')).toEqual({
      outcome: `${NAVIGATION_403} (Cloudflare challenge not completed within 30ms)`,
      waits: 1,
    });
  });

  it('a closed window or crash while waiting keeps its own message (only a timeout is "not completed")', () => {
    const closed = `rejectWith('TargetCloseError', 'Navigation failed because browser has disconnected!')`;
    expect(runNavigateTo('CHALLENGE', [closed])).toEqual({
      outcome: 'Navigation failed because browser has disconnected!',
      waits: 1,
    });
  });

  it('a hard block after the challenge (403 without the header) fails with the original text', () => {
    expect(runNavigateTo('CHALLENGE', ['PLAIN_403'])).toEqual({
      outcome: NAVIGATION_403,
      waits: 1,
    });
  });

  it('a plain 403 (no challenge header) still fails at once, exactly as before the patch', () => {
    expect(runNavigateTo('PLAIN_403', ['OK'])).toEqual({ outcome: NAVIGATION_403, waits: 0 });
  });
});

describe('israeli-bank-scrapers Cloudflare challenge patch — source guard', () => {
  it('base-scraper-with-browser.js waits out a cf-mitigated: challenge response in navigateTo', () => {
    expectSourceMatches(
      scrapersLibPath('lib/scrapers/base-scraper-with-browser.js'),
      NAVIGATE_TO_WAITS_FOR_CLOUDFLARE_CHALLENGE,
      CLOUDFLARE_CHALLENGE_HEADER,
      CLOUDFLARE_CHALLENGE_GIVE_UP_SUFFIX
    );
  });
});

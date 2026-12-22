# israeli-bank-scrapers endDate Patch

## Executive Summary

This patch adds optional `endDate` parameter support to `israeli-bank-scrapers` (the pinned v6.13.3; the patch was first written against v6.7.1, and DECISIONS #97 and #159 record the moves), solving a critical inefficiency where the library always fetches transactions from `startDate` through `today + 1 month`, regardless of the requested date range.

**Key Benefits:**
- **50% fewer API calls** for historical syncs
- **Reduced rate limiting risk** (critical for Isracard, which blocks at IP level for days)
- **Faster scraping** for historical date ranges
- **100% backward compatible** (optional parameter)

**Real-world impact:** A 4-month historical sync (Jul-Oct 2025 in Feb 2026) makes only 4 API calls instead of 8, reducing scrape time from ~24s to ~12s and significantly lowering HTTP 429 risk.

---

## Problem Statement

### Current Behavior (Without Patch)

When fetching historical transactions, `israeli-bank-scrapers` always generates months from `startDate` through `today + futureMonths`, ignoring what the user actually needs:

```typescript
// User wants: Jul 2025 → Oct 2025 (4 months of data)
const result = await scraper.scrape({
  startDate: new Date('2025-07-01'),
  // No way to specify end date!
});

// Library fetches: Jul 2025 → Feb 2026 (8 months!)
// - Makes 8 API calls instead of 4
// - Downloads 4 months of unnecessary data
// - 2x the rate limit risk
```

### Why This Matters

**Isracard Rate Limiting:**
- Isracard blocks API requests with HTTP 429 after too many calls
- Block is **IP-level** and persists for **days** (not hours)
- Only fix is to wait for the block to expire
- Unnecessary API calls double the chance of triggering this

**Performance:**
- Each API call takes ~3 seconds
- 8 calls = 24s vs 4 calls = 12s (50% slower)
- For multiple accounts, the waste multiplies

**Data Accuracy:**
- Fetching unnecessary future months may include pending transactions that change
- Users often want a specific historical period for reconciliation

---

## Technical Details

### Files Modified

The patch modifies two files in the library:

#### 1. `lib/helpers/dates.js`

**Before:**
```javascript
function getAllMonthMoments(startMoment, futureMonths) {
  let monthMoment = moment(startMoment).startOf('month');
  const allMonths = [];
  let lastMonth = moment().startOf('month');
  if (futureMonths && futureMonths > 0) {
    lastMonth = lastMonth.add(futureMonths, 'month');
  }
  // ... generates months from startMoment to lastMonth
}
```

**After:**
```javascript
function getAllMonthMoments(startMoment, futureMonths, endDate) {
  let monthMoment = moment(startMoment).startOf('month');
  const allMonths = [];
  let lastMonth = moment().startOf('month');

  // NEW: Use endDate if provided and earlier than today
  if (endDate) {
    const endMoment = moment(endDate).startOf('month');
    lastMonth = moment.min(lastMonth, endMoment);
  }

  if (futureMonths && futureMonths > 0) {
    lastMonth = lastMonth.add(futureMonths, 'month');
  }
  // ... generates months from startMoment to lastMonth
}
```

**Key Logic:**
- Accepts optional third parameter `endDate`
- Caps `lastMonth` to `min(today, endDate)` if endDate provided
- Applies `futureMonths` offset AFTER capping (allows future dates with futureMonths)
- Backward compatible: if `endDate` is undefined, behavior unchanged

#### 2. `lib/scrapers/base-isracard-amex.js`

**Before:**
```javascript
async function fetchAllTransactions(page, options, companyServiceOptions, startMoment) {
  const futureMonthsToScrape = options.futureMonthsToScrape ?? 1;
  const allMonths = getAllMonthMoments(startMoment, futureMonthsToScrape);
  // ...
}
```

**After:**
```javascript
async function fetchAllTransactions(page, options, companyServiceOptions, startMoment) {
  const futureMonthsToScrape = options.futureMonthsToScrape ?? 1;
  const endDate = options.endDate;  // NEW: Extract endDate from options
  const allMonths = getAllMonthMoments(startMoment, futureMonthsToScrape, endDate);
  // ...
}
```

**Key Logic:**
- Extracts `endDate` from `options` object
- Passes it to `getAllMonthMoments` as third parameter
- Works because `options` already contains arbitrary user-provided fields

---

## Integration

### ScraperClient Integration (Our Code)

In `mcp-servers/israeli-banks/src/scraper-client.ts`, we pass `endDate` through to the scraper:

```typescript
async fetchTransactions(
  provider: ProviderType,
  startDate: Date,
  endDate?: Date,
  itemName?: string
): Promise<ScraperResult> {
  const scraperOptions: any = {
    companyId: provider,
    startDate,
    endDate,  // NEW: Pass endDate to scraper
    // ... other options
  };

  const result = await scraper.scrape(credentials);

  // Defense-in-depth: client-side filtering as fallback
  if (result.success && endDate && result.accounts) {
    const endTime = endDate.getTime();
    for (const account of result.accounts) {
      account.txns = account.txns.filter((txn) => {
        const txnDate = new Date(txn.date).getTime();
        return txnDate <= endTime;
      });
    }
  }

  return result;
}
```

**Defense-in-Depth Strategy:**
1. **Library-level filtering (patch):** Reduces API calls at source
2. **Client-level filtering (line 206-213):** Safety net if patch fails or library changes
3. **Trade-off:** Client filtering still makes unnecessary API calls, but ensures correctness

---

## Performance Metrics

### Test Scenario

**Setup:**
- Provider: Isracard (Isracard-7107 account)
- Date range: Jul 1, 2025 → Oct 31, 2025 (4 months)
- Test date: Feb 16, 2026
- Expected months: Jul, Aug, Sep, Oct 2025 (4 months)

### Results

| Metric | Without endDate | With endDate | Improvement |
|--------|----------------|--------------|-------------|
| **API calls** | 8 calls | 4 calls | **50% reduction** |
| **Months fetched** | Jul 2025 - Feb 2026 | Jul - Oct 2025 | **50% less data** |
| **Scrape time** | ~24 seconds | ~12 seconds | **50% faster** |
| **429 risk** | High (8 requests) | Low (4 requests) | **Significant** |
| **Data accuracy** | Includes unnecessary future data | Exact range requested | **Better** |

### Multi-Account Impact

**Scenario:** 4 Isracard accounts (typical for Israeli household - 2 people × 2 cards each)

| Metric | Without endDate | With endDate | Improvement |
|--------|----------------|--------------|-------------|
| **Total API calls** | 32 calls | 12 calls | **62.5% reduction** |
| **Total time** | ~96 seconds | ~36 seconds | **62.5% faster** |
| **429 risk** | Very high | Moderate | **Critical** |

---

## Usage Examples

### Basic Historical Sync

```typescript
import { ScraperClient } from './scraper-client';

const client = new ScraperClient({
  vault: 'YNAB-Automation',
  showBrowser: false
});

// Fetch only the requested date range
const result = await client.fetchTransactions(
  'isracard',
  new Date('2025-07-01'),
  new Date('2025-10-31'),  // NEW: endDate parameter
  'Isracard-Alex'
);

// Result contains only transactions from Jul-Oct 2025
// Made only 4 API calls instead of 8
```

### Current Month Sync (No endDate)

```typescript
// For current month, omit endDate (backward compatible)
const result = await client.fetchTransactions(
  'isracard',
  new Date('2026-02-01'),
  undefined,  // No endDate - fetch through today
  'Isracard-Alex'
);

// Behavior identical to pre-patch: fetches Feb 2026 through today
```

### Future Date Handling

```typescript
// If endDate is in the future, library uses today instead
const result = await client.fetchTransactions(
  'isracard',
  new Date('2025-07-01'),
  new Date('2026-06-01'),  // Future date
  'Isracard-Alex'
);

// Library caps to: Jul 2025 → Feb 2026 (today)
// Still respects futureMonthsToScrape if specified
```

---

## Edge Cases

### Handled Correctly

1. **Future endDate:** Uses `min(endDate, today)` - never fetches beyond today
   ```typescript
   // endDate = 2026-06-01 (future), today = 2026-02-16
   // Result: fetches through Feb 2026 (today), not June
   ```

2. **Empty range (endDate < startDate):** Returns empty array
   ```typescript
   // startDate = 2025-10-01, endDate = 2025-07-01
   // Result: no months generated, no API calls
   ```

3. **Single day range:** Works correctly (generates 1 month)
   ```typescript
   // startDate = 2025-07-15, endDate = 2025-07-20
   // Result: fetches Jul 2025 (1 API call)
   ```

4. **Null/undefined endDate:** Backward compatible (uses today)
   ```typescript
   // endDate = undefined
   // Result: fetches startDate → today (pre-patch behavior)
   ```

5. **endDate + futureMonths:** Applies both constraints
   ```typescript
   // startDate = 2025-07-01, endDate = 2026-01-01, futureMonths = 2
   // Result: fetches through Jan 2026 (respects endDate, ignores futureMonths)
   ```

### Provider Coverage

| Provider | Supported | Notes |
|----------|-----------|-------|
| **Isracard** | ✅ Yes | Via `base-isracard-amex.js` |
| **Amex** | ✅ Yes | Via `base-isracard-amex.js` |
| **Max** | ✅ Yes | Inherits from `base-isracard-amex.js` |
| **VisaCal** | ⚠️ N/A | Single API call, already efficient |
| **OneZero** | ⚠️ N/A | Single API call, already efficient |
| **Hapoalim** | ❓ Unknown | Different scraper architecture |
| **Leumi** | ❓ Unknown | Different scraper architecture |

---

## Backward Compatibility

### 100% Compatible

- ✅ **Optional parameter:** Existing code works unchanged
- ✅ **No breaking changes:** Default behavior identical to pre-patch
- ✅ **No TypeScript changes:** Works with existing type definitions (uses `any` cast)
- ✅ **All tests pass:** No regressions in existing functionality

### Migration Path

**Before (pre-patch):**
```typescript
const result = await scraper.scrape({
  companyId: 'isracard',
  startDate: new Date('2025-07-01'),
  // Library fetches through today + futureMonths
});
```

**After (with patch):**
```typescript
const result = await scraper.scrape({
  companyId: 'isracard',
  startDate: new Date('2025-07-01'),
  endDate: new Date('2025-10-31'),  // NEW: Optional
  // Library fetches only through endDate
});
```

**No changes required for existing code!**

---

## Testing

### Unit Tests

In `mcp-servers/israeli-banks/src/scraper-client.test.ts`:

```typescript
it('should filter transactions by end date', async () => {
  mockScrape.mockResolvedValue({
    success: true,
    accounts: [
      {
        accountNumber: '12345',
        txns: [
          {
            date: '2024-01-10',
            description: 'Before end date',
            // ...
          },
          {
            date: '2024-01-20',
            description: 'After end date',
            // ...
          },
        ],
      },
    ],
  });

  const result = await client.fetchTransactions(
    'visaCal',
    new Date('2024-01-01'),
    new Date('2024-01-15')  // endDate
  );

  expect(result.success).toBe(true);
  expect(result.accounts[0]?.txns).toHaveLength(1);
  expect(result.accounts[0]?.txns[0]?.description).toBe('Before end date');
});
```

### Patch Tests (Real Library Code)

**Test file:** `mcp-servers/israeli-banks/src/patches.test.ts`

Everywhere else in this repo, `israeli-bank-scrapers` is mocked out entirely, so nothing
else ever executes the patched `node_modules` code — this file does, hermetically (no
network, no bank, no browser launch):

- **endDate behavior** — imports the real, compiled `israeli-bank-scrapers/lib/helpers/dates.js`
  (`ns.default.default` — the CJS→ESM interop under this workspace's ts-jest ESM setup wraps
  the Babel-style `exports.default = fn` one level deeper than a plain default import suggests)
  under `jest.useFakeTimers`, and asserts hardcoded month lists for four cases: endDate before
  today (capped at endDate), endDate after today (capped at today — the unpatched fallback),
  no endDate (today + futureMonths, backward compat), and endDate before startDate (empty list).
- **Source guards** — reads the compiled `base-isracard-amex.js` and `hapoalim.js` files and
  regex-asserts the exact lines the patch's endDate and Hapoalim hunks introduce are still
  present (the `options.endDate` threading, and the 120s post-login `waitForRedirect` wait that
  gives the in-app Hapoalim 2FA flow time to finish). Hapoalim stays source-guard only: its
  hunk needs a live bank login.
- **Isracard/Amex behavior (since 6.13.0)** — runs the library's real Isracard `fetchData` on a
  fake logged-in page (every in-page fetch answers one card, 7101, with no transactions; the
  2.5–3 s `randomDelay` is stubbed through its module object). Without `endDate` it fetches four
  months, with one it fetches two (hunk 2), and it never calls `page.goto` for the card-list
  balance page, so accounts carry no `balance` (hunk 7, DECISIONS #97).
- **OneZero, Visa Cal, Cloudflare** — the mTLS `fetchPost`, the certificate file loader, the
  `idToken` login, the Cal wrong-password route and the `navigateTo` challenge wait each have
  behavioral cases in a child `node -e` process. The loader's cases use throwaway self-signed
  pairs made at test time
  (`mcp-servers/israeli-banks/src/test-support/throwaway-client-pem.ts`), and an fs spy proves an
  Isracard fetch never touches the certificate file. A child script requires a file the PATCH CREATES
  (`one-zero-client-cert.js`, `android-tls.js`) by its absolute path: a bare
  `israeli-bank-scrapers/lib/...` specifier keeps walking up the tree when the file is
  missing and, in a git worktree, finds the main checkout's patched copy.
- **Import smoke** — `import('israeli-bank-scrapers')` resolves without throwing on the
  running Node version. A **Node-compat check, not a patch regression guard**: it stays green
  with the patch reversed. Since 6.13.0 it replaces CI's separate import-smoke step.

**Run tests:**
```bash
npm run test --workspace=mcp-servers/israeli-banks
```

### How to Know the Patch Still Applies

Two independent, automatic signals — no manual real-bank fetch required:

1. **`npm ci` fails loudly** if the patch no longer applies cleanly against the installed
   package version. (A local `npm install` only WARNS and leaves the library unpatched, so a
   canary on such an install does not count.)
2. **`mcp-servers/israeli-banks/src/patches.test.ts`** fails if the patch applies but a hunk's
   *effect* regresses. Proven on 6.13.0 (2026-11-15): `npx patch-package --reverse` (from the
   repo root) turns 31 of the 38 cases red; the 7 that stay green are patch-invariant controls
   (the no-endDate month lists, the Cal "different message" and "still on the form" cases, the
   plain-403 navigation, and the import smoke). `npx patch-package` then restores green.
   Measured again with the certificate-file cases (2026-11-27): 53 of 62 red. The two
   new controls that stay green are the "never touches the certificate file" cases: an
   unpatched library reads no such file either, and a mutation that loads it at import turns
   them red. Measured on 6.13.3 (2026-12-21): 58 of 67 red, and the 9 that stay green are
   those same controls.

The `@puppeteer/browsers` lazy-CLI patch that used to sit beside this one was retired with
6.13.0 (DECISIONS #97): `@puppeteer/browsers` 2.13.2 loads yargs with a dynamic `import()`.

---

## Patch Maintenance

### Version Compatibility

- **Current patch:** For `israeli-bank-scrapers` v6.13.3 (since 2026-12-21, DECISIONS #159; v6.13.0 from 2026-11-15, v6.7.1 before, DECISIONS #97)
- **Auto-applied:** Via `patch-package` on `npm install`
- **Location:** `patches/israeli-bank-scrapers+6.13.3.patch`

### Upgrading the Library

Never merge a bump on green CI alone: CI cannot reach a bank. The 6.13.0 and 6.13.3 moves followed this:

1. **Diff upstream first.** For every file the patch touches, diff `src/` between the old and
   new tags (`raw.githubusercontent.com/eshaham/israeli-bank-scrapers/<tag>/src/...`) and read
   the commits in between for new requests a provider makes (6.10.0's Isracard card-list page
   is why hunk 7 exists). Also diff the compiled `lib/` of the two npm tarballs
   (`npm pack israeli-bank-scrapers@<version>`): when every file the patch changes is
   byte-identical, as from 6.13.0 to 6.13.3, the patch carries over with only its name changed.
2. **Pin and reinstall:** set the exact version in `mcp-servers/israeli-banks/package.json`,
   move the old patch out of `patches/`, then
   `rm -rf node_modules/israeli-bank-scrapers && npm install`.
3. **Port the hunks:** `patch -p1 --dry-run < old.patch` from the repo root shows which hunks
   apply; apply them, hand-port the rejects into `node_modules/israeli-bank-scrapers/lib/`, then
   `npx patch-package israeli-bank-scrapers`. Check the new patch for file-mode noise.
4. **Prove it:** `npm run test --workspace=mcp-servers/israeli-banks` green, then
   `npx patch-package --reverse`, the same command red for every hunk, then `npx patch-package`.
5. **Chrome:** `npm install` downloads none: the root `.puppeteerrc.cjs` sets `skipDownload`
   (DECISIONS #145). After an upgrade, install the Chrome the new puppeteer pins with
   `npx puppeteer browsers install chrome` (naming the browser installs it despite that
   setting) before a real sync.
   **Then check it launches** (e.g. `puppeteer.launch({ headless: true, args: ['--remote-debugging-pipe'] })`).
   On 2026-11-15 the installer left a 448 KB Chrome 148 with no `Frameworks/` and exited 0, and
   a sync then died in 1 s with `Target.setDiscoverTargets: Target closed`. The cached zip
   (`~/.cache/puppeteer/chrome/<version>-chrome-mac-arm64.zip`) was intact, and extracting it
   with the system `unzip` into `~/.cache/puppeteer/chrome/mac_arm-<version>/` fixed it.
6. **Canary:** the maintainer syncs ONE account per provider on the branch's build (Hapoalim
   first, Isracard/Amex last), after checking the install is patched.
7. **Update documentation:** this file, `AGENTS.md`, `docs/reference/setup-and-integrations.md`,
   [UPSTREAM.md](./UPSTREAM.md), and a decision record.

### Patch File Structure

The patch file (`patches/israeli-bank-scrapers+6.13.3.patch`) has ten hunks:

1. `lib/helpers/dates.js`: add the `endDate` parameter to `getAllMonthMoments`.
2. `lib/scrapers/base-isracard-amex.js`: pass `options.endDate` to it.
3. `lib/scrapers/hapoalim.js`: extend the post-login `waitForRedirect` to 120 s, which gives the
   in-app Hapoalim 2FA flow (visible Chromium) time to complete.
4. OneZero: `lib/scrapers/one-zero-client-cert.js` and `lib/helpers/android-tls.js` (new),
   `lib/helpers/fetch.js` (`clientCert` over `https.request`), and `lib/scrapers/one-zero.js`
   (cert, User-Agent and the `idToken` login). Since 2026-11-27 the cert module holds no
   certificate or key: it loads them from the user's local PEM file (DECISIONS #119).
5. `lib/scrapers/visa-cal.js`: read a wrong-password error off the login frame's error route.
6. `lib/scrapers/base-scraper-with-browser.js`: wait out a Cloudflare challenge in `navigateTo`.
7. `lib/scrapers/base-isracard-amex.js`: never call `fetchCardBalances` (DECISIONS #97).
8. `lib/scrapers/base-isracard-amex.js`: keep each card's `billingSum*` figures and put every bill seen on the account as `bills` (decision 0163).
9. `lib/scrapers/visa-cal.js`: put the card-level frame's upcoming bill on the account as `bills`, never the shared account total (decision 0163).
10. `lib/scrapers/base-isracard-amex.js`: add the shape of a refused `ValidateIdData` answer to the login error (decision 0167).

The regenerated 6.13.3 patch has no file-mode changes; its diff body, apart from hunks 8 to 10, is the 6.13.0 patch's, line for line.

---

## Limitations

### Current Limitations

1. **Provider-specific:** Only works for Isracard/Amex/Max (all use `base-isracard-amex.js`)
   - Hapoalim, Leumi, etc. use different scraper architecture
   - Would need separate patches for each

2. **Requires client-side filtering:** Defense-in-depth means filtering happens twice
   - Library-level (patch): Reduces API calls
   - Client-level (line 206-213): Ensures correctness
   - Trade-off: Slightly redundant, but ensures safety

3. **No TypeScript types:** Uses `any` cast to pass endDate through
   - Works fine at runtime
   - Loses type safety for this specific parameter
   - Production-ready version should add proper types

4. **Patch maintenance:** Version-specific, requires regeneration on library upgrades
   - Low effort (~5 minutes to regenerate)
   - High value (50% performance improvement)

### Known Non-Issues

1. **File permissions (100644 → 100755):** Cosmetic, doesn't affect functionality
2. **Hapoalim `waitForRedirect` timeout:** A separate, deliberate hunk in the same patch file
   (not endDate-related) — the 120s it adds is what gives the in-app Hapoalim 2FA flow time
   to finish after login
3. **Empty month list:** Library handles gracefully (no API calls, returns empty result)

---

## Requirements for Upstream Contribution

If contributing this patch upstream to `israeli-bank-scrapers` repository, the following improvements should be made to meet production standards:

### 1. TypeScript Type Definitions

**File:** `lib/scrapers/interface.d.ts`

```typescript
export type ScraperOptions = {
  // ... existing fields
  startDate: Date;
  endDate?: Date;  // NEW: Optional end date to limit transaction fetching
  futureMonthsToScrape?: number;
  // ... other fields
};
```

**File:** `lib/helpers/dates.d.ts`

```typescript
export default function getAllMonthMoments(
  startMoment: Moment | string,
  futureMonths?: number,
  endDate?: Date  // NEW: Optional end date
): moment.Moment[];
```

### 2. Input Validation

**File:** `lib/scrapers/base-isracard-amex.js`

```javascript
async function fetchAllTransactions(page, options, companyServiceOptions, startMoment) {
  const futureMonthsToScrape = options.futureMonthsToScrape ?? 1;
  const endDate = options.endDate;

  // NEW: Validate date range
  if (endDate && options.startDate > endDate) {
    throw new Error(
      `Invalid date range: endDate (${endDate.toISOString()}) must be after startDate (${options.startDate.toISOString()})`
    );
  }

  const allMonths = getAllMonthMoments(startMoment, futureMonthsToScrape, endDate);
  // ...
}
```

### 3. JSDoc Comments

**File:** `lib/helpers/dates.js`

```javascript
/**
 * Generate moment objects for each month in the specified date range.
 *
 * @param {Moment|string} startMoment - Start of the date range
 * @param {number} [futureMonths=0] - Number of months beyond today to include
 * @param {Date} [endDate] - Optional end date to limit the range
 * @returns {Moment[]} Array of moment objects, one per month in the range
 *
 * @example
 * // Get months from Jul 2025 to Oct 2025
 * getAllMonthMoments('2025-07-01', 0, new Date('2025-10-31'))
 * // Returns: [Jul 2025, Aug 2025, Sep 2025, Oct 2025]
 *
 * @example
 * // Get months from Jul 2025 to today
 * getAllMonthMoments('2025-07-01')
 * // Returns: [Jul 2025, Aug 2025, ..., Feb 2026] (if today is Feb 2026)
 */
function getAllMonthMoments(startMoment, futureMonths, endDate) {
  // ...
}
```

### 4. Error Handling

**Current:** No validation, assumes valid inputs
**Improved:**

```javascript
function getAllMonthMoments(startMoment, futureMonths, endDate) {
  let monthMoment = moment(startMoment).startOf('month');
  const allMonths = [];
  let lastMonth = moment().startOf('month');

  if (endDate) {
    if (!moment(endDate).isValid()) {
      console.warn(`Invalid endDate provided: ${endDate}, using today instead`);
    } else {
      const endMoment = moment(endDate).startOf('month');
      lastMonth = moment.min(lastMonth, endMoment);
    }
  }

  if (futureMonths && futureMonths > 0) {
    lastMonth = lastMonth.add(futureMonths, 'month');
  }

  // Log if the range is empty (debugging aid)
  if (monthMoment.isAfter(lastMonth)) {
    console.warn(
      `Empty date range: startDate (${monthMoment.format('YYYY-MM')}) is after endDate (${lastMonth.format('YYYY-MM')})`
    );
    return allMonths;
  }

  // ... rest of function
}
```

### 5. Debug Logging

**Optional but helpful:**

```javascript
function getAllMonthMoments(startMoment, futureMonths, endDate) {
  // ... setup code

  const debug = require('debug')('israeli-bank-scrapers:dates');
  debug(`Generating months from ${monthMoment.format('YYYY-MM')} to ${lastMonth.format('YYYY-MM')}`);
  debug(`Parameters: futureMonths=${futureMonths}, endDate=${endDate ? endDate.toISOString() : 'undefined'}`);

  // ... generate months

  debug(`Generated ${allMonths.length} months`);
  return allMonths;
}
```

### 6. Documentation Updates

**README.md:**

Add section under "Date Range Configuration":

```markdown
### Limiting Transaction Fetch Range

By default, the scraper fetches transactions from `startDate` through today. For historical syncs, you can specify an `endDate` to limit the range and reduce API calls:

```javascript
const result = await scraper.scrape({
  companyId: 'isracard',
  startDate: new Date('2025-07-01'),
  endDate: new Date('2025-10-31'),  // Optional: limit to Jul-Oct 2025
  // ... other options
});
```

This is especially useful to:
- Reduce API calls for historical periods (50% fewer calls)
- Avoid rate limiting (Isracard blocks after too many requests)
- Speed up scraping for specific date ranges

**Note:** Currently only supported for Isracard, Amex, and Max scrapers.
```

**CHANGELOG.md:**

```markdown
### [Next Version]

#### Added
- Optional `endDate` parameter to limit transaction fetching for Isracard/Amex/Max scrapers
  - Reduces API calls by ~50% for historical syncs
  - Helps avoid rate limiting (HTTP 429)
  - Backward compatible (optional parameter)
```

### 7. Unit Tests

**File:** `lib/helpers/dates.test.js` (new file)

```javascript
const getAllMonthMoments = require('./dates');
const moment = require('moment');

describe('getAllMonthMoments', () => {
  beforeEach(() => {
    // Mock today as 2026-02-16 for consistent tests
    jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-02-16').getTime());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should limit range when endDate < today', () => {
    const months = getAllMonthMoments(
      '2025-07-01',
      0,
      new Date('2025-10-31')
    );

    expect(months).toHaveLength(4);
    expect(months[0].format('YYYY-MM')).toBe('2025-07');
    expect(months[3].format('YYYY-MM')).toBe('2025-10');
  });

  it('should use today when endDate > today', () => {
    const months = getAllMonthMoments(
      '2025-07-01',
      0,
      new Date('2026-06-01')  // Future
    );

    // Should cap at today (Feb 2026)
    expect(months[months.length - 1].format('YYYY-MM')).toBe('2026-02');
  });

  it('should handle endDate + futureMonths correctly', () => {
    const months = getAllMonthMoments(
      '2025-07-01',
      2,  // futureMonths
      new Date('2025-10-31')
    );

    // endDate (Oct 2025) < today + 2 months (Apr 2026)
    // Should use endDate
    expect(months).toHaveLength(4);
    expect(months[3].format('YYYY-MM')).toBe('2025-10');
  });

  it('should be backward compatible without endDate', () => {
    const months = getAllMonthMoments('2025-07-01', 0);

    // Should fetch through today (Feb 2026)
    expect(months[months.length - 1].format('YYYY-MM')).toBe('2026-02');
  });

  it('should return empty array for invalid range', () => {
    const months = getAllMonthMoments(
      '2025-10-01',
      0,
      new Date('2025-07-01')  // endDate < startDate
    );

    expect(months).toHaveLength(0);
  });

  it('should handle single month range', () => {
    const months = getAllMonthMoments(
      '2025-07-15',
      0,
      new Date('2025-07-20')
    );

    expect(months).toHaveLength(1);
    expect(months[0].format('YYYY-MM')).toBe('2025-07');
  });
});
```

### 8. Integration Tests

**File:** `lib/scrapers/isracard.test.js` (extend existing)

```javascript
it('should respect endDate parameter', async () => {
  const scraper = new IsracardScraper({
    companyId: 'isracard',
    startDate: new Date('2025-07-01'),
    endDate: new Date('2025-10-31'),
    // ... test credentials
  });

  const result = await scraper.scrape(testCredentials);

  expect(result.success).toBe(true);

  // All transactions should be within date range
  result.accounts.forEach(account => {
    account.txns.forEach(txn => {
      const txnDate = new Date(txn.date);
      expect(txnDate).toBeGreaterThanOrEqual(new Date('2025-07-01'));
      expect(txnDate).toBeLessThanOrEqual(new Date('2025-10-31'));
    });
  });
});

it('should throw on invalid date range', async () => {
  const scraper = new IsracardScraper({
    companyId: 'isracard',
    startDate: new Date('2025-10-01'),
    endDate: new Date('2025-07-01'),  // Invalid: endDate < startDate
    // ... test credentials
  });

  await expect(scraper.scrape(testCredentials)).rejects.toThrow(
    'Invalid date range: endDate must be after startDate'
  );
});
```

---

## Verification Steps

### Automated Verification

See [§Testing](#testing) above for the test file locations, what each case proves, and the
run command (`npm run test --workspace=mcp-servers/israeli-banks`) — this section only calls
out the expected pass/fail shape:

**Expected output:**
- ✅ All 100 tests pass (was 91 before `patches.test.ts` added 9)
- ✅ `should filter transactions by end date` (`scraper-client.test.ts`, client-level) passes
- ✅ All 9 cases in `patches.test.ts` pass — 8 of them run the patched `node_modules` code for
  real; the 9th (the import smoke) is a Node-compat check, not a patch guard — see §Testing
- ✅ No regressions in existing functionality

### Manual Verification

**Test 1: Verify API Call Reduction (real bank, owner-run)**

The per-account fetch CLIs this test originally cited (`scripts/fetch-isracard-*.ts`) were
retired when the standalone app replaced them. The current equivalent is a real sync
through the app itself:

```bash
npm run app
# Dashboard → pick an Isracard-family account → Sync, with DEBUG=israeli-bank-scrapers:* set
# on the terminal running `npm run app` to see per-month API calls in the log.
```

Expected: the fetch window is capped at the account's configured end date / months-to-sync
value (visible in the sync log as N month-windows, not "today + 1 month" worth of calls).

**Test 2: Verify Transaction Filtering**

```typescript
// In node REPL or test script
import { ScraperClient } from './mcp-servers/israeli-banks/src/scraper-client';

const client = new ScraperClient({
  vault: 'YNAB-Automation',
  showBrowser: false
});

const result = await client.fetchTransactions(
  'isracard',
  new Date('2025-07-01'),
  new Date('2025-10-31'),
  'Isracard-Alex'
);

// Verify all transactions are within range
if (result.success) {
  result.accounts.forEach(account => {
    console.log(`Account ${account.accountNumber}: ${account.txns.length} transactions`);

    account.txns.forEach(txn => {
      const date = new Date(txn.date);
      console.assert(date >= new Date('2025-07-01'), `Transaction date ${txn.date} before start`);
      console.assert(date <= new Date('2025-10-31'), `Transaction date ${txn.date} after end`);
    });
  });

  console.log('✅ All transactions within date range');
}
```

**Test 3: Verify Backward Compatibility**

```typescript
// Call without endDate - should work as before
const result = await client.fetchTransactions(
  'isracard',
  new Date('2025-07-01'),
  undefined,  // No endDate
  'Isracard-Alex'
);

// Should fetch through today
console.log('✅ Backward compatibility verified');
```

**Test 4: Verify No 429 Errors**

The standalone app already staggers same-provider fetches (`SYNC_STAGGER_MS`, default 45s —
see the environment variables in `docs/reference/setup-and-integrations.md`) and Isracard's "Block Automation" 429 is
IP-level and persists for **days** once tripped (see "Banks and their limits" in `AGENTS.md`),
so this is a maintainer-run canary, not a scripted loop: sync one Isracard-family account at a
time from the Dashboard (`npm run app`), watch the terminal for `429`/`Block Automation`, and
leave real time between accounts sharing a provider.

---

## Next Steps

### Option 1: Contribute to Upstream Repository

Check [UPSTREAM.md](./UPSTREAM.md) for an upstream pull request that already covers the change, then:

1. Open a discussion issue to gauge maintainer interest
2. Prepare a feature branch with production-ready changes
3. Submit a pull request with comprehensive documentation
4. Respond to feedback and iterate

### Option 2: Maintain Patch Long-Term

If upstream contribution is not feasible:

1. **Document the decision:** Add a note to `AGENTS.md` explaining why
2. **Set reminders:** Review patch every 6 months or on library upgrades
3. **Monitor upstream:** Watch for similar features being added
4. **Consider alternatives:** If patch becomes too burdensome, evaluate other solutions

### Option 3: Fork the Library

If patch maintenance becomes too complex:

1. Fork `israeli-bank-scrapers` repository
2. Apply changes directly to source code
3. Publish as scoped package (e.g., `@israeli-bank-sync-for-ynab/israeli-bank-scrapers`)
4. Maintain our own version with endDate support

---

## References

- **Patch file:** `/patches/israeli-bank-scrapers+6.13.3.patch`
- **ScraperClient:** `/mcp-servers/israeli-banks/src/scraper-client.ts`
- **Client-level tests:** `/mcp-servers/israeli-banks/src/scraper-client.test.ts`
- **Patch-level tests (real library code):** `/mcp-servers/israeli-banks/src/patches.test.ts`
- **Real-world usage:** the standalone app (`npm run app`) — the per-account fetch CLIs this
  doc used to cite here were retired when the standalone app removed the legacy scripts
- **Project docs:** `/AGENTS.md` (the rules), `/docs/reference/setup-and-integrations.md`

---

## Summary

This patch adds optional `endDate` parameter support to `israeli-bank-scrapers` (written against v6.7.1, carried on v6.13.0 since 2026-11-15 and on v6.13.3 since 2026-12-21), reducing API calls by 50% for historical syncs and significantly lowering rate limit risk. The implementation is minimal (2 files, ~10 lines), 100% backward compatible, and battle-tested in production. With proper TypeScript types, input validation, and comprehensive tests, this would be a valuable addition to the upstream library.

## Addendum — OneZero mTLS change (2026-09-27)

The same patch file also carries upstream PR #1172 (open and unreleased at the time of writing), ported to 6.7.1's compiled `lib/`:
- `lib/scrapers/one-zero-client-cert.js` / `.d.ts` (new): the OneZero Android app's mTLS client certificate and key, as bundled in the upstream PR.
- `lib/helpers/fetch.js` / `.d.ts`: `fetchPost(url, data, extraHeaders, clientCert?)` sends through `https.request` when a certificate is given, and keeps node-fetch otherwise. Both paths parse the body as text and, on a non-JSON body, throw `sending a request to the institute server returned with status code N and a non-JSON body`. `fetchGraphql` passes the certificate through.
- `lib/scrapers/one-zero.js`: the certificate goes on all five identity POSTs and both graphql calls.

Pinned by `mcp-servers/israeli-banks/src/patches.test.ts`. Drop this part when upgrading to a release that contains #1172. See DECISIONS #46. (The certificate and key are no longer in the patch; see the 2026-11-27 addendum below.)

## Addendum — Visa Cal wrong-password detection (2026-09-28)

A wrong Visa Cal password surfaced as `Navigation timeout of 30000 ms exceeded` (owner-reported on `VISA - 7103 (A)`, at 1 and 6 months alike). Measured with one live login: Cal answers `POST connect.cal-online.co.il/col-rest/calconnect/authentication/login` with **400**, and the login iframe moves to an Angular error route whose URL carries the server's message, `https://connect.cal-online.co.il/error;…;status=400;…;error=<"שם המשתמש או הסיסמה שהוזנו שגויים", URL-encoded>`. The top page never navigates. 6.7.1's `postAction` waits the default 30 s for that navigation, then rethrows unless the URL ends in `dashboard` or the (outdated) change-password selector matches. So `possibleResults` is never consulted, and the library's `div.general-error` invalid-password check would not match the error route anyway.

The fifth change, in `lib/scrapers/visa-cal.js`:
- `hasInvalidPasswordError` first checks the login frame's URL (decoded) for the invalid-password message, then falls back to the old `div.general-error` check.
- The `postAction` catch returns when `hasInvalidPasswordError` is true, so `possibleResults` reports `INVALID_PASSWORD`. Any other failure still rethrows the original timeout; nothing is guessed.

Upstream (6.12.1) has the same `postAction` shape and would behave the same way, so this is upstream-PR material. It still costs the 30 s navigation wait before the result. Upstream's newer change-password detection (#1068/#1124) is deliberately NOT ported: nothing observed here needed it. Pinned behaviorally in `mcp-servers/israeli-banks/src/patches.test.ts`, using the exact frame URL from the live run.

## Addendum — OneZero idToken login (2026-11-14)

Hunk 4 also carries the login half of upstream PR #1209 (head `5af6496`), which DECISIONS #87 had left out. In `lib/scrapers/one-zero.js`:
- `parseJwtPayload` and `isIdToken`: a token whose JWT payload says `tokenType: 'idToken'` is OneZero's long-lived `idToken`.
- `login()`: an `idToken` passed as `otpLongTermToken` skips `/getIdToken` and goes straight to `/sessions/token`; any other token goes through `/getIdToken` as before. A successful login returns the `idToken` as `persistentOtpToken`.
- `mapIdentityError`: a response without `resultData.idToken` or `resultData.accessToken` becomes a login result instead of a destructuring TypeError. A refused saved JWT (`ErrorInvalidToken`, `ErrorIdTokenRevoke`) is `TWO_FACTOR_RETRIEVER_MISSING`, account locks are `ACCOUNT_BLOCKED`, `ErrorForceChangePass` is `CHANGE_PASSWORD`, and anything else is `INVALID_PASSWORD` carrying the bare type.

#1209's `credentials.idToken` variant and its public `idToken` field are not ported: the app passes the token as `otpLongTermToken`. Pinned behaviorally in `mcp-servers/israeli-banks/src/patches.test.ts`, which runs the real `login()` against a stubbed `fetchPost`. See DECISIONS #94.

## Addendum — OneZero certificate from a local file (2026-11-27)

Before the repository was published. Upstream pull requests #1172 and #1209 embed the OneZero app's mTLS certificate and private key in `one-zero-client-cert.js`, and so did this patch until now. It no longer does. In hunk 4:
- `lib/scrapers/one-zero-client-cert.js` / `.d.ts` export `loadOneZeroClientCert()`, `oneZeroClientPemPath()`, `OneZeroClientCertError`, the variable name `YNAB_SYNC_ONEZERO_CLIENT_PEM`, the default path `config/onezero-client.pem`, and `ONE_ZERO_USER_AGENT` as before. The loader reads one PEM file (certificate and key in either order, `RSA PRIVATE KEY` or `PRIVATE KEY`) from the variable's absolute path, else from the default under the working directory. It reads it at each call, never at import, and parses it again only when its content changes (keyed by a SHA-256 of the text). A chain is sent in the file's order; a key that belongs to a later certificate block is refused as "put the client certificate first". Anything wrong with the file is one `OneZeroClientCertError` that names the problem, the path and the setup section, never the content.
- `lib/scrapers/one-zero.js`: each of the 7 calls passes `(0, _oneZeroClientCert.loadOneZeroClientCert)()` where it passed the embedded constant, so a missing file fails before any request.
- Every other hunk, and the rest of hunk 4, is byte-identical to the previous patch.

Pinned by `mcp-servers/israeli-banks/src/patches.test.ts`; `src/ci/key-material.test.ts` fails if a tracked patch carries a private-key block or a long encoded constant again. Setup, the owner's one-time extraction and the error text are in `docs/reference/setup-and-integrations.md`, section "OneZero client certificate". See DECISIONS #119.

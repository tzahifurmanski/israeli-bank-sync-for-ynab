/**
 * scripts/fetch-hapoalim.ts — one-time Hapoalim device registration / manual fetch.
 *
 * Bank Hapoalim triggers SMS-based 2FA on the first login from a new device and
 * CANNOT run headless. The web sync now handles this in-app (the sync worker opens
 * a visible Chromium for hapoalim — see scripts/sync-cli.ts); this script remains
 * as the FALLBACK for that flow. Run it in a VISIBLE browser to complete
 * the 2FA / fetch manually; the device registration persists for later runs.
 *
 *   ISRAELI_BANKS_SHOW_BROWSER=true ISRAELI_BANKS_VAULT=YNAB-Automation \
 *     npx tsx scripts/fetch-hapoalim.ts [startDate=YYYY-MM-DD] [itemName=BankHapoalim]
 *
 * Writes the fetched transactions to data/hapoalim-fetched.json for manual
 * inspection. (The retired create-*-session scripts used to consume this file;
 * the standalone app's in-app sync now fetches and stages a review session
 * itself — this script is only the device-registration / manual fallback.)
 */
import { resolve } from 'path';
import { writeJsonAtomic } from '../src/sync/write-json-atomic.js';
import { israelYmd } from '../src/sync/calendar.js';
import { fallbackFetchStart } from '../src/sync/sync-windows.js';
import { ScraperClient } from '../mcp-servers/israeli-banks/src/scraper-client.js';

async function main(): Promise<void> {
  const startArg = process.argv[2];
  const itemName = process.argv[3] ?? 'BankHapoalim';
  // Israel midnight of the given day, else of the app's one-month lookback start: every scraper
  // stamps a row at the host's local midnight, so a UTC-midnight start dropped the first day.
  const start = fallbackFetchStart(startArg);
  const vault = process.env.ISRAELI_BANKS_VAULT ?? 'YNAB-Automation';
  const showBrowser = process.env.ISRAELI_BANKS_SHOW_BROWSER === 'true';

  if (!showBrowser) {
    console.warn(
      '⚠  ISRAELI_BANKS_SHOW_BROWSER is not "true" — Hapoalim 2FA on a new device needs a VISIBLE browser.'
    );
    console.warn(
      `   Re-run:  ISRAELI_BANKS_SHOW_BROWSER=true ISRAELI_BANKS_VAULT=${vault} npx tsx scripts/fetch-hapoalim.ts`
    );
  }

  console.log(
    `Fetching Hapoalim ("${itemName}") since ${israelYmd(start.getTime())} — vault "${vault}", showBrowser=${showBrowser}`
  );

  const scraper = new ScraperClient({ vault, showBrowser });
  const result = await scraper.fetchTransactions('hapoalim', start, undefined, itemName);

  if (!result.success) {
    // Note: scraper error messages can embed an op:// credential ref — safe to show
    // in this interactive CLI, but the web pipeline redacts it.
    console.error(`✗ Fetch failed (${result.errorType}): ${result.errorMessage}`);
    process.exit(1);
  }

  const dataDir = resolve(import.meta.dirname, '..', 'data');
  const outPath = resolve(dataDir, 'hapoalim-fetched.json');
  const txns = result.accounts.flatMap((a) => a.txns);
  // Raw bank rows: writeJsonAtomic creates the directory and writes the file owner-only (0600).
  await writeJsonAtomic(outPath, txns);

  console.log(`✓ Device registered + ${txns.length} transactions written to ${outPath}`);
  console.log('  Subsequent Hapoalim syncs from the web app should now work without 2FA.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

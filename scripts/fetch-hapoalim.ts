/**
 * scripts/fetch-hapoalim.ts — one-time Hapoalim device registration / manual fetch.
 *
 * Bank Hapoalim triggers SMS-based 2FA on the first login from a new device and
 * CANNOT run headless. The web sync now handles this in-app (the sync worker opens
 * a visible Chromium for hapoalim — see scripts/sync-cli.ts); this script remains
 * as the FALLBACK for that flow. Run it in a VISIBLE browser to complete
 * the 2FA / fetch manually; the device registration persists for later runs.
 *
 *   ISRAELI_BANKS_SHOW_BROWSER=true npx tsx scripts/fetch-hapoalim.ts [startDate=YYYY-MM-DD] [itemName]
 *
 * It reads the logins as the app does at start (`config/accounts.json` says where each is in
 * 1Password, DECISIONS #175). `itemName` picks one; the default is the first Hapoalim account.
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
import { loadConfiguredCredentials, pickLogin } from '../src/credentials/credential-load.js';
import { collectSecretValues } from '../src/credentials/credential-store.js';
import { describeError, registerSecretValues } from '../src/sync/redact.js';
import { ScraperClient } from '../mcp-servers/israeli-banks/src/scraper-client.js';

async function main(): Promise<void> {
  const startArg = process.argv[2];
  // Israel midnight of the given day, else of the app's one-month lookback start: every scraper
  // stamps a row at the host's local midnight, so a UTC-midnight start dropped the first day.
  const start = fallbackFetchStart(startArg);
  const showBrowser = process.env.ISRAELI_BANKS_SHOW_BROWSER === 'true';

  if (!showBrowser) {
    console.warn(
      '⚠  ISRAELI_BANKS_SHOW_BROWSER is not "true" — Hapoalim 2FA on a new device needs a VISIBLE browser.'
    );
    console.warn('   Re-run:  ISRAELI_BANKS_SHOW_BROWSER=true npx tsx scripts/fetch-hapoalim.ts');
  }

  const { bundle } = await loadConfiguredCredentials(resolve(import.meta.dirname, '..', 'config'));
  registerSecretValues(collectSecretValues(bundle));
  const { itemName, fields } = pickLogin(bundle, 'hapoalim', process.argv[3]);

  console.log(
    `Fetching Hapoalim ("${itemName}") since ${israelYmd(start.getTime())}, showBrowser=${showBrowser}`
  );

  const scraper = new ScraperClient({ credentials: { [itemName]: fields }, showBrowser });
  const result = await scraper.fetchTransactions('hapoalim', start, undefined, itemName);

  if (!result.success) {
    console.error(`✗ Fetch failed (${result.errorType}): ${describeError(result.errorMessage)}`);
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
  console.error('Error:', describeError(err));
  process.exit(1);
});

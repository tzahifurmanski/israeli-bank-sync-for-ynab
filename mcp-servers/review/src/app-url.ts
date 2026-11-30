/**
 * app-url.ts — where the review server finds the running app, and the one validator for the
 * override (DECISIONS #131).
 *
 * The server reads and writes review sessions only through the app's own HTTP routes, so every
 * rule those routes enforce applies to it. The app listens on 127.0.0.1:3141. An override may
 * point only at THIS machine: the same rule as `src/sync/ynab-base-url.ts`'s validator for the
 * worker's YNAB base URL, mirrored here because this workspace compiles with `rootDir: ./src`
 * (like `mcp-servers/israeli-banks/src/israel-day.ts`; keep the two in step).
 *
 * Accepted: `http://127.0.0.1:<port>` or `http://localhost:<port>` (exact hostname, explicit
 * numeric port), no credentials, query or fragment, and a path of nothing or `/`. The result is
 * always `http://<host>:<port>`. Anything else throws; the message names the variable and never
 * echoes the value.
 */

export const APP_URL_ENV = 'YNAB_SYNC_APP_URL';

/** Where `npm run app` serves the app. */
export const DEFAULT_APP_URL = 'http://127.0.0.1:3141';

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost']);

/** The app's base URL: the default when the variable is unset or blank, else a validated one. */
export function resolveAppUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return DEFAULT_APP_URL;
  const fail = (): never => {
    throw new Error(
      `${APP_URL_ENV} must be an http URL for 127.0.0.1 or localhost with an explicit port (the app runs on this machine only)`
    );
  };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return fail();
  }
  if (
    url.protocol !== 'http:' ||
    !LOOPBACK_HOSTNAMES.has(url.hostname) ||
    !/^\d+$/.test(url.port) ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    (url.pathname !== '' && url.pathname !== '/')
  ) {
    return fail();
  }
  return `http://${url.hostname}:${url.port}`;
}

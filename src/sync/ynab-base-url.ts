/**
 * ynab-base-url.ts — the one validator for a YNAB base-URL override.
 *
 * The sync worker and the web server send the YNAB access token to whatever host the YNAB client
 * targets, so an override may only ever point at THIS machine. Two variables use the same check,
 * each read by exactly one caller and never widened:
 *   - `YNAB_SYNC_TEST_YNAB_BASE_URL` (`resolveYnabBaseUrl` below): test-only. The spawned-worker
 *     test (`src/ci/worker-spawn.test.ts`) runs the real worker offline against a loopback fake.
 *     It is never set for a real run (docs/reference/setup-and-integrations.md).
 *   - `YNAB_SYNC_DEMO_YNAB_URL`: demo mode's stand-in YNAB. Read only by `src/sync/demo-mode.ts`,
 *     only while the demo switch is on, and only together with the demo's fake token
 *     (DECISIONS #129).
 *
 * Accepted: `http://127.0.0.1:<port>` or `http://localhost:<port>` (exact hostname, explicit
 * numeric port), no credentials, query or fragment, and a path of nothing, `/` or `/v1`
 * (a trailing slash is fine). The result is always `http://<host>:<port>/v1`. Anything else
 * throws; the message names the variable and never echoes the value (it may hold a secret).
 */

export const YNAB_BASE_URL_ENV = 'YNAB_SYNC_TEST_YNAB_BASE_URL';

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost']);
const ALLOWED_PATHS: ReadonlySet<string> = new Set(['', '/', '/v1', '/v1/']);

/**
 * `raw` as a validated loopback `/v1` base URL, or a throw naming `variable` (never the value).
 * `note` says in the message why the variable is restricted. Blank or unset is the caller's case.
 */
export function loopbackYnabBaseUrl(raw: string, variable: string, note: string): string {
  const fail = (): never => {
    throw new Error(
      `${variable} must be an http URL for 127.0.0.1 or localhost with an explicit port (${note})`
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
    !ALLOWED_PATHS.has(url.pathname)
  ) {
    return fail();
  }
  return `http://${url.hostname}:${url.port}/v1`;
}

/** `undefined` (unset or blank → the client's default) or a validated loopback base URL. */
export function resolveYnabBaseUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  return loopbackYnabBaseUrl(raw, YNAB_BASE_URL_ENV, 'loopback only, test-only');
}

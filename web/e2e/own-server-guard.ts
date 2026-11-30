/**
 * Refuse to run the suite against a server that is not its own.
 *
 * `web/playwright.config.ts` has `reuseExistingServer: !CI`, so whatever already listens on
 * a webServer's port is used as-is — on the owner's machine that can be the LIVE app, with
 * real credentials and the real budget behind it. Two checks run in `globalSetup`, before any
 * spec, and use only read-only GETs:
 *
 *   1. `GET /api/credentials/status` must show the bundle `YNAB_SYNC_FAKE_CREDENTIALS=1`
 *      installs (`status: 'ready'`, bank items exactly `['Fake-Item']`). A real app shows its
 *      real item names, or a not-yet-loaded status.
 *   2. `GET /api/dashboard` must report a sentinel budget name that `globalSetup` just wrote
 *      into the e2e root's `config/accounts.json`. That proves the server reads the e2e root,
 *      which a stale `next dev` left over from before this suite had its own root (fake
 *      credentials, but reading the checkout's real `config/`) would not.
 *
 * What this cannot prevent: Playwright's own readiness probe (one GET of the server's URL)
 * is sent before `globalSetup` runs, and a server that satisfies BOTH checks while pointing
 * at real files would need to be built to fool them.
 *
 * Standalone on purpose: no Playwright and no `e2e-root` import, so a unit test can drive it
 * against a stub server (src/ci/e2e-root-guard.test.ts).
 */

type FetchLike = (
  url: string
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The one bank item the fake credential bundle holds (web/src/lib/credentials.ts). */
export const FAKE_BANK_ITEM = 'Fake-Item';

function portOf(baseURL: string): string {
  return new URL(baseURL).port || '(default)';
}

async function getJson(baseURL: string, route: string, fetchImpl: FetchLike): Promise<unknown> {
  const port = portOf(baseURL);
  let response;
  try {
    response = await fetchImpl(new URL(route, baseURL).toString());
  } catch (error) {
    throw new Error(
      `e2e guard: nothing answered GET ${route} on port ${port}. The suite needs its own web server there.`,
      { cause: error }
    );
  }
  if (!response.ok) {
    throw new Error(`e2e guard: GET ${route} on port ${port} returned HTTP ${response.status}.`);
  }
  return response.json();
}

/** The server on `baseURL` must be running with the fake credential bundle. */
export async function assertFakeCredentials(
  baseURL: string,
  fetchImpl: FetchLike = fetch,
  settleMs = 15_000
): Promise<void> {
  type Status = { status?: unknown; bankItemNames?: unknown } | null;
  const deadline = Date.now() + settleMs;
  let body = (await getJson(baseURL, '/api/credentials/status', fetchImpl)) as Status;
  // `next dev` runs instrumentation on the first request, so the very first answer can still
  // be `unloaded`/`loading` for an e2e server; give it a moment before calling it foreign.
  while ((body?.status === 'unloaded' || body?.status === 'loading') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    body = (await getJson(baseURL, '/api/credentials/status', fetchImpl)) as Status;
  }
  const items = body?.bankItemNames;
  const isFake =
    body?.status === 'ready' &&
    Array.isArray(items) &&
    items.length === 1 &&
    items[0] === FAKE_BANK_ITEM;
  if (!isFake) {
    throw new Error(
      `e2e guard: the server on port ${portOf(baseURL)} is not an e2e server (its credentials are not the fake bundle). ` +
        'Refusing to run: it may be your live app. Stop it, or free the port, and run again.'
    );
  }
}

/** The bank items the demo's credential bundle holds (src/sync/demo-mode.ts `DEMO_LOGINS`). */
export const DEMO_BANK_ITEMS = [
  'Demo-OneZero',
  'Demo-VisaCal',
  'Demo-Max-Alex',
  'Demo-Max-Sam',
  'Demo-Amex',
];

/**
 * The server on `baseURL` must be a DEMO server (DECISIONS #129): ready, flagged `demo: true`,
 * holding exactly the demo's invented bank items. Such a server can reach no bank and no real
 * YNAB, which is why the demo spec runs its real sync and import unstubbed. Anything else (the
 * live app, a plain e2e server) is refused.
 */
export async function assertDemoServer(
  baseURL: string,
  fetchImpl: FetchLike = fetch,
  settleMs = 15_000
): Promise<void> {
  type Status = { status?: unknown; bankItemNames?: unknown; demo?: unknown } | null;
  const deadline = Date.now() + settleMs;
  let body = (await getJson(baseURL, '/api/credentials/status', fetchImpl)) as Status;
  while ((body?.status === 'unloaded' || body?.status === 'loading') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    body = (await getJson(baseURL, '/api/credentials/status', fetchImpl)) as Status;
  }
  const items = body?.bankItemNames;
  const isDemo =
    body?.status === 'ready' &&
    body.demo === true &&
    Array.isArray(items) &&
    items.length === DEMO_BANK_ITEMS.length &&
    DEMO_BANK_ITEMS.every((item, i) => items[i] === item);
  if (!isDemo) {
    throw new Error(
      `e2e guard: the server on port ${portOf(baseURL)} is not a demo server. ` +
        'Refusing to run the demo spec against it: it may be your live app.'
    );
  }
}

/** The server on `baseURL` must read the e2e root: it must report `sentinelBudgetName`. */
export async function assertReadsE2eRoot(
  baseURL: string,
  sentinelBudgetName: string,
  fetchImpl: FetchLike = fetch
): Promise<void> {
  const body = (await getJson(baseURL, '/api/dashboard', fetchImpl)) as {
    budgetName?: unknown;
  } | null;
  if (body?.budgetName !== sentinelBudgetName) {
    throw new Error(
      `e2e guard: the server on port ${portOf(baseURL)} does not read the e2e project root ` +
        '(YNAB_SYNC_PROJECT_ROOT). It is probably a stale dev server started without it, ' +
        "reading this checkout's real config/ and data/. Stop it and run again."
    );
  }
}

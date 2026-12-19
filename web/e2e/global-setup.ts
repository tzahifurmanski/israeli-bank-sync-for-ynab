import type { FullConfig } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { clearAccounts, createE2eRoot, seedAccounts } from './e2e-root';
import { assertDemoServer, assertFakeCredentials, assertReadsE2eRoot } from './own-server-guard';
import { acknowledgeYnabNotice } from './ynab-acknowledgement';

/** The project whose server is the demo (`npm run demo`), checked as one (DECISIONS #129). */
export const DEMO_PROJECT = 'chromium-demo';

/**
 * Runs once per `playwright test`, after the webServers are up (or reused) and before any spec:
 *
 *   1. Recreate the e2e project root empty (web/e2e/e2e-root.ts).
 *   2. Refuse to go on if either base URL answers from a server that is not this suite's own
 *      (web/e2e/own-server-guard.ts) — read-only GETs only.
 *   3. Refuse to go on if the demo project's base URL is not a demo server: it runs on a root of
 *      its own that the demo launcher made, so it is checked as a demo, not against the e2e root.
 *   4. Acknowledge YNAB's third-party notice through the app's own route (DECISIONS #158), as a
 *      person does once on a real machine, so the specs meet the app and not the notice. The
 *      demo needs none: it never shows the notice.
 *
 * `reuseExistingServer: !CI` means a live app on :3141 would otherwise be driven by the specs.
 */
export default async function globalSetup(config: FullConfig): Promise<void> {
  await createE2eRoot();

  const urlsOf = (projects: FullConfig['projects']): string[] => [
    ...new Set(projects.map((project) => project.use.baseURL).filter((url) => url !== undefined)),
  ];
  const demoURLs = urlsOf(config.projects.filter((p) => p.name === DEMO_PROJECT));
  const baseURLs = urlsOf(config.projects.filter((p) => p.name !== DEMO_PROJECT));

  // Credentials first: it is the check that cannot disturb a real app. Only a server that
  // passed it is asked to read the sentinel config.
  for (const baseURL of baseURLs) await assertFakeCredentials(baseURL);
  for (const baseURL of demoURLs) await assertDemoServer(baseURL);

  const sentinel = `e2e-root-sentinel-${randomUUID()}`;
  // One synthetic mapping: the file must pass config/accounts.schema.json (DECISIONS #122), or
  // the dashboard reports it invalid and never reads its budget name.
  await seedAccounts({
    budgetName: sentinel,
    mappings: [
      {
        ynabAccountId: 'e2ed0000-0000-4000-8000-000000000000',
        ynabAccountName: 'Sentinel',
        provider: 'max',
      },
    ],
  });
  try {
    for (const baseURL of baseURLs) await assertReadsE2eRoot(baseURL, sentinel);
  } finally {
    await clearAccounts();
  }

  // Only now: every base URL has proved it is this suite's own server on this suite's root.
  for (const baseURL of baseURLs) await acknowledgeYnabNotice(baseURL);
}

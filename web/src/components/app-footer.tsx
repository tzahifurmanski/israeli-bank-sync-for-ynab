/* ============================================================
   The app's footer, on every page: what the app is not (YNAB's and the banks'),
   its licence and warranty, and a link to the source. FIXED TEXT ONLY, every
   string from `@sync/product`. No hooks and no `'use client'`: a server
   component in the layout, and a plain child of the global error screen.
   ============================================================ */

import {
  BANKS_NON_AFFILIATION,
  LICENCE_NOTICE,
  REPOSITORY_URL,
  YNAB_NON_AFFILIATION,
} from '@sync/product';

export function AppFooter() {
  return (
    <footer
      data-testid="app-footer"
      className="mx-auto mt-8 max-w-5xl space-y-1 border-t border-border px-4 py-6 text-xs leading-relaxed text-text-muted"
    >
      <p>{YNAB_NON_AFFILIATION}</p>
      <p>{BANKS_NON_AFFILIATION}</p>
      <p>
        {LICENCE_NOTICE}{' '}
        <a
          href={REPOSITORY_URL}
          target="_blank"
          rel="noreferrer noopener"
          className="underline underline-offset-2 hover:text-text-secondary"
        >
          Source code
        </a>
      </p>
    </footer>
  );
}

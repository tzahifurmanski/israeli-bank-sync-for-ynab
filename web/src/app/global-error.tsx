'use client';

/* ============================================================
   The root layout itself failed: the demo banner, the credentials gate or the
   document. Next then renders this file IN PLACE of the root layout, so it brings its
   own <html> and <body>, the app's fonts and styles, and a <title>. Without the layout
   there is no demo banner here. Fixed text and Next's reference only, as on the page
   error screen.

   The way back is a plain anchor, a full page load, not a `Link`: the layout is what
   failed, and a client-side navigation to the address already open (the dashboard
   failing on `/`) would change nothing. `eslint.config.mjs` allow-lists this file for
   `@next/next/no-html-link-for-pages`, with that reason.
   ============================================================ */

import { PRODUCT_NAME } from '@sync/product';
import { AppFooter } from '@/components/app-footer';
import { DASHBOARD_LINK_TEXT, ErrorScreen, type NextErrorProps } from '@/components/error-screen';
import { useErrorReference } from '@/hooks/use-error-reference';
import './fonts.css';
import './globals.css';

export default function GlobalError({ error, retry }: NextErrorProps) {
  const reference = useErrorReference(error);
  return (
    <html lang="en">
      <body className="bg-background text-text-primary min-h-screen antialiased">
        <title>{`${PRODUCT_NAME}: something went wrong`}</title>
        <ErrorScreen
          reference={reference}
          onRetry={retry}
          homeLink={<a href="/">{DASHBOARD_LINK_TEXT}</a>}
          scope="app"
        />
        <AppFooter />
      </body>
    </html>
  );
}

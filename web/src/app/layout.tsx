// src/app/layout.tsx
// fonts.css (self-hosted fonts, DECISIONS #88) must load before globals.css, which reads its
// --font-* variables.

import type { Metadata } from 'next';
import { PRODUCT_NAME, PRODUCT_TAGLINE } from '@sync/product';
import { Toaster } from '@/components/ui/sonner';
import { AppFooter } from '@/components/app-footer';
import { BrowserErrorReporter } from '@/components/browser-error-reporter';
import { CredentialsGate } from '@/components/credentials-gate';
import { DemoBanner } from '@/components/demo-banner';
import { RunningSyncBar } from '@/components/running-sync-bar';
import { SyncNotifications } from '@/components/sync-notifications';
import { YnabAcknowledgementGate } from '@/components/ynab-acknowledgement-gate';
import './fonts.css';
import './globals.css';

export const metadata: Metadata = {
  title: PRODUCT_NAME,
  description: PRODUCT_TAGLINE,
  // A local app on the owner's machine: nothing for a search engine to index.
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-background text-text-primary min-h-screen antialiased">
        <BrowserErrorReporter />
        {/* Demo mode only (DECISIONS #129): above the gate, so it shows on every page. */}
        <DemoBanner />
        <CredentialsGate>
          {/* YNAB's third-party notice, once (DECISIONS #158): inside the credentials gate so it
              shows after 1Password is unlocked, and reads the demo flag that gate provides. */}
          <YnabAcknowledgementGate>
            <RunningSyncBar />
            {children}
          </YnabAcknowledgementGate>
          <SyncNotifications />
        </CredentialsGate>
        <AppFooter />
        <Toaster />
      </body>
    </html>
  );
}

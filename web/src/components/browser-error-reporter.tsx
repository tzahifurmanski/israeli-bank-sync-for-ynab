'use client';

import { useEffect } from 'react';
import { reportBrowserError } from '@/lib/browser-errors';

/**
 * Listens for the errors and rejected promises nothing in the page caught. Mounted once, in the
 * root layout, outside the gates. An error React catches in a boundary never gets here: the error
 * screens report theirs (`useErrorReference`).
 */
export function BrowserErrorReporter(): null {
  useEffect(() => {
    // Without an error object there is only a message, which is never sent: the browser's own
    // notices (a ResizeObserver loop) and other origins' scripts come that way.
    const onError = (event: ErrorEvent) => {
      if (event.error !== null && event.error !== undefined) {
        void reportBrowserError('uncaught', event.error);
      }
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      void reportBrowserError('rejection', event.reason);
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
    };
  }, []);
  return null;
}

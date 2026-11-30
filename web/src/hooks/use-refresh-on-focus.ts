'use client';

import { useEffect } from 'react';

/**
 * Call `refresh` whenever the window regains focus, for as long as the component is mounted.
 *
 * The review screens load their sessions once. An AI agent proposing through the review MCP
 * server meanwhile (DECISIONS #131) would leave a tab showing a row as it was; coming back to the
 * tab reloads it (`refreshLoadedSessions`), and the server refuses an approval sent from a tab
 * that still has not seen the change. The listener is attached in an effect and removed on unmount.
 */
export function useRefreshOnFocus(refresh: () => unknown): void {
  useEffect(() => {
    const onFocus = (): void => {
      void refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);
}

'use client';

/* ============================================================
   Whether this server is a demo (DECISIONS #129), for client components whose
   wording must change in one. The ONE source is the credentials gate: it already
   fetches `/api/credentials/status`, whose projection carries `demo: true` in demo
   mode, and it provides this context to everything it renders. A component never
   fetches the status itself and never reads an environment variable (a client bundle
   cannot see the server's). Outside a provider the answer is `false`, the real app.
   ============================================================ */

import { createContext, useContext } from 'react';

const DemoModeContext = createContext(false);

export const DemoModeProvider = DemoModeContext.Provider;

/** True only on a demo server. */
export function useDemoMode(): boolean {
  return useContext(DemoModeContext);
}

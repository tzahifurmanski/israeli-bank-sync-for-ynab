'use client';

/* ============================================================
   A render error in any page. Next wraps every route segment in an error
   boundary with this file as its fallback, INSIDE the root layout, so the demo banner
   and the credentials gate stay on screen. It shows fixed text and Next's reference
   only (see `components/error-screen.tsx`), and it logs nothing itself: a client
   component cannot reach `logServer`, and the server logs its own failures through
   `instrumentation.ts`.

   `retry` (stable since Next 16.3) refreshes the route from the server and then
   renders the segment again; `reset` would only re-render it.
   ============================================================ */

import { ErrorScreen, type NextErrorProps } from '@/components/error-screen';

export default function AppError({ error, retry }: NextErrorProps) {
  return <ErrorScreen error={error} onRetry={retry} />;
}

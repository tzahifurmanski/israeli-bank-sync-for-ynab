'use client';

/* ============================================================
   A render error in any page. Next wraps every route segment in an error
   boundary with this file as its fallback, INSIDE the root layout, so the demo banner
   and the credentials gate stay on screen. It shows fixed text and Next's reference
   only (see `components/error-screen.tsx`). The server logs its own failures through
   `instrumentation.ts`; one in the page is reported by `useErrorReference`, which also
   gives the reference to show.

   `retry` (stable since Next 16.3) refreshes the route from the server and then
   renders the segment again; `reset` would only re-render it.
   ============================================================ */

import { ErrorScreen, type NextErrorProps } from '@/components/error-screen';
import { useErrorReference } from '@/hooks/use-error-reference';

export default function AppError({ error, retry }: NextErrorProps) {
  return <ErrorScreen reference={useErrorReference(error)} onRetry={retry} />;
}

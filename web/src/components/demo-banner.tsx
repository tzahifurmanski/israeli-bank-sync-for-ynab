/* ============================================================
   The demo-mode banner (DECISIONS #129). A SERVER component: whether it renders
   is server state, read when the page is requested (`connection()` makes every
   page render per request), never a build-time constant. A normal build serves
   a demo server and a real one alike, and only the demo server shows it.
   ============================================================ */

import { connection } from 'next/server';
import { FlaskConical } from 'lucide-react';
import { DEMO_BANNER_TEXT, isDemoMode } from '@sync/demo-mode';

export async function DemoBanner() {
  await connection();
  if (!isDemoMode()) return null;
  return (
    <div
      role="status"
      data-testid="demo-banner"
      className="flex items-center justify-center gap-2 border-b border-warning/30 bg-warning/12 px-4 py-2 text-sm font-medium text-[color:var(--warn-ink)]"
    >
      <FlaskConical aria-hidden="true" className="size-4" />
      <span>{DEMO_BANNER_TEXT}</span>
    </div>
  );
}

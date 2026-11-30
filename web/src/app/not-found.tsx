/* ============================================================
   An address with no page: the root `not-found.tsx` answers every unmatched
   URL, inside the root layout (demo banner and credentials gate kept), with a 404.
   ============================================================ */

import { NotFoundScreen } from '@/components/error-screen';

export default function NotFound() {
  return <NotFoundScreen />;
}

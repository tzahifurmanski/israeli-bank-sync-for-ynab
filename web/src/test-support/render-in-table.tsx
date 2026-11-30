import type { ReactNode } from 'react';
import { render } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';

/**
 * Render review row component(s) inside the `<table><tbody>` + tooltip context they need — the one
 * harness for `transaction-row`, `pending-update-row` and the Profiler pair test, instead of a
 * private copy per file.
 */
export function renderInTable(ui: ReactNode) {
  return render(
    <TooltipProvider>
      <table>
        <tbody>{ui}</tbody>
      </table>
    </TooltipProvider>
  );
}

// @vitest-environment jsdom
import { type ReactNode } from 'react';
import { afterEach, describe, it, expect } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { StatusBadge } from './status-badge';

afterEach(() => cleanup());

function renderBadge(ui: ReactNode) {
  return render(<TooltipProvider>{ui}</TooltipProvider>);
}

describe('StatusBadge', () => {
  it('renders a History chip for payee_history', () => {
    renderBadge(<StatusBadge source="payee_history" />);
    expect(screen.getByText('History')).toBeInTheDocument();
  });

  it('renders an AI chip with a sparkle icon for AI-derived sources', () => {
    const { container } = renderBadge(
      <StatusBadge source="business_name" reason="Matched business name" />
    );
    expect(screen.getByText('AI')).toBeInTheDocument();
    expect(container.querySelector('.lucide-sparkles')).toBeTruthy();
  });

  it('renders a Manual chip for manual', () => {
    renderBadge(<StatusBadge source="manual" />);
    expect(screen.getByText('Manual')).toBeInTheDocument();
  });

  it('renders a Rule chip for a provider-rules pre-assignment', () => {
    renderBadge(<StatusBadge source="rule" />);
    expect(screen.getByText('Rule')).toBeInTheDocument();
  });

  it('renders a "Same payee" chip for a propagated category', () => {
    renderBadge(
      <StatusBadge source="session_learned" reason='Same payee as "BE", categorized earlier' />
    );
    expect(screen.getByText('Same payee')).toBeInTheDocument();
  });

  it('renders a rose "Needs category" chip when the source is missing', () => {
    renderBadge(<StatusBadge source={undefined} />);
    expect(screen.getByText('Needs category')).toBeInTheDocument();
  });

  it('wraps the chip in a tooltip trigger when a reason is given', () => {
    const { container } = renderBadge(
      <StatusBadge source="payee_history" reason="Seen 4× before" />
    );
    expect(container.querySelector('[data-slot="tooltip-trigger"]')).toBeTruthy();
  });

  it('renders a bare badge (no tooltip) when there is no reason', () => {
    const { container } = renderBadge(<StatusBadge source="payee_history" />);
    expect(container.querySelector('[data-slot="tooltip-trigger"]')).toBeFalsy();
  });
});

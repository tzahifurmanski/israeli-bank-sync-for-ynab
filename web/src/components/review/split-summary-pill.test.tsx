// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { SplitSummaryPill } from './split-summary-pill';

afterEach(() => cleanup());

describe('SplitSummaryPill', () => {
  describe('editable variant', () => {
    it('renders an expand/collapse button naming the line count', () => {
      render(
        <SplitSummaryPill
          variant="editable"
          lineCount={2}
          open={false}
          editorId="editor-1"
          onClick={vi.fn()}
        />
      );
      const btn = screen.getByRole('button');
      expect(btn).toHaveTextContent('Split · 2 lines');
      expect(btn).toHaveAttribute('aria-expanded', 'false');
      expect(btn).toHaveAttribute('aria-controls', 'editor-1');
    });

    it('reflects an open state via aria-expanded', () => {
      render(
        <SplitSummaryPill
          variant="editable"
          lineCount={2}
          open
          editorId="editor-1"
          onClick={vi.fn()}
        />
      );
      expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'true');
    });

    it('calls onClick when clicked', () => {
      const onClick = vi.fn();
      render(
        <SplitSummaryPill
          variant="editable"
          lineCount={3}
          open={false}
          editorId="editor-1"
          onClick={onClick}
        />
      );
      fireEvent.click(screen.getByRole('button'));
      expect(onClick).toHaveBeenCalledTimes(1);
    });
  });

  describe('readonly variant', () => {
    it('renders a locked, non-interactive pill with a screen-reader hint', () => {
      render(<SplitSummaryPill variant="readonly" lineCount={3} hintId="hint-1" />);
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
      const pill = screen.getByText(/Split · 3 lines/);
      expect(pill).toHaveAttribute('aria-disabled', 'true');
      expect(pill).toHaveAttribute('aria-describedby', 'hint-1');
      expect(document.getElementById('hint-1')).toHaveTextContent(
        "This transaction is already split in YNAB. Sub-categories can't be changed from here."
      );
    });
  });
});

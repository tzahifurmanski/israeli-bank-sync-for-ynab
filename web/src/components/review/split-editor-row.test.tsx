// @vitest-environment jsdom
import { type ReactNode } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { SplitEditorRow } from './split-editor-row';
import { splitLine as line } from '@sync/test-support';
import type { SplitLine, SyncSessionCategory } from '@sync/types';

afterEach(() => cleanup());

const categories: SyncSessionCategory[] = [
  {
    groupId: 'g1',
    groupName: 'Health',
    categories: [
      { id: 'c-med', name: 'Medical', fullName: '🩺 Medical' },
      { id: 'c-personal', name: 'Personal Care', fullName: '🪥 Personal Care' },
    ],
  },
];

// An invented ₪412.36 outflow.
const TOTAL_MILLI = -412360;

function renderRow(ui: ReactNode) {
  return render(
    <table>
      <tbody>{ui}</tbody>
    </table>
  );
}

const balancedTwoLines: SplitLine[] = [
  line({ lineId: 'sl-1', amount: -300000, categoryId: 'c-med', categoryName: '🩺 Medical' }),
  line({
    lineId: 'sl-2',
    amount: -112360,
    categoryId: 'c-personal',
    categoryName: '🪥 Personal Care',
  }),
];

describe('SplitEditorRow', () => {
  it('renders one line per initial split line with its category and amount', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="חברת ביטוח לדוגמה"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByText('🩺 Medical')).toBeInTheDocument();
    expect(screen.getByLabelText('Amount for line 1')).toHaveValue('300.00');
    expect(screen.getByText('🪥 Personal Care')).toBeInTheDocument();
    expect(screen.getByLabelText('Amount for line 2')).toHaveValue('112.36');
  });

  it('shows the heading with the row total', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="חברת ביטוח לדוגמה"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByText('Split ₪412.36 across categories')).toBeInTheDocument();
  });

  it('shows Balanced for a split that sums to the row total', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByText('Balanced ✓')).toBeInTheDocument();
  });

  it('shows the outstanding remainder when a line amount is reduced (300→200 ⇒ Remaining ₪212.36)', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={[
          line({ lineId: 'sl-1', amount: -300000, categoryId: 'c-med', categoryName: 'Medical' }),
        ]}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText('Amount for line 1'), { target: { value: '200' } });
    expect(screen.getByText('Remaining ₪212.36')).toBeInTheDocument();
  });

  it('pre-fills a newly added line with the outstanding remainder', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={[
          line({ lineId: 'sl-1', amount: -300000, categoryId: 'c-med', categoryName: 'Medical' }),
        ]}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    fireEvent.click(screen.getByText('+ Add line'));
    expect(screen.getByLabelText('Amount for line 2')).toHaveValue('112.36');
  });

  it('assigns the remainder to the last line when the balance chip is clicked', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={[
          line({ lineId: 'sl-1', amount: -300000, categoryId: 'c-med', categoryName: 'Medical' }),
          line({
            lineId: 'sl-2',
            amount: -100000,
            categoryId: 'c-personal',
            categoryName: 'Personal Care',
          }),
        ]}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByText('Remaining ₪12.36')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Remaining ₪12.36'));
    expect(screen.getByText('Balanced ✓')).toBeInTheDocument();
    expect(screen.getByLabelText('Amount for line 2')).toHaveValue('112.36');
  });

  it('disables Save and names the first blocking reason when a line has no category', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={[
          line({ lineId: 'sl-1', amount: -300000, categoryId: 'c-med', categoryName: 'Medical' }),
          line({ lineId: 'sl-2', amount: -112360, categoryId: null, categoryName: null }),
        ]}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: 'Save split' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Every line needs a category');
  });

  it('disables Save when the lines don’t sum to the row total', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={[
          line({ lineId: 'sl-1', amount: -300000, categoryId: 'c-med', categoryName: 'Medical' }),
          line({
            lineId: 'sl-2',
            amount: -100000,
            categoryId: 'c-personal',
            categoryName: 'Personal Care',
          }),
        ]}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: 'Save split' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Remaining must be 0.00');
  });

  it('disables Save with fewer than two lines', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={[
          line({
            lineId: 'sl-1',
            amount: TOTAL_MILLI,
            categoryId: 'c-med',
            categoryName: 'Medical',
          }),
        ]}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: 'Save split' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('A split needs at least 2 lines');
  });

  it('enables Save for a balanced two-line split and emits milliunit lines carrying the parent sign', () => {
    const onSave = vi.fn();
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={onSave}
      />
    );
    const save = screen.getByRole('button', { name: 'Save split' });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledWith([
      expect.objectContaining({ lineId: 'sl-1', amount: -300000, categoryId: 'c-med' }),
      expect.objectContaining({ lineId: 'sl-2', amount: -112360, categoryId: 'c-personal' }),
    ]);
  });

  it('honors an explicitly typed negative without double-applying the parent sign', () => {
    const onSave = vi.fn();
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={[
          line({ lineId: 'sl-1', categoryId: 'c-med', categoryName: 'Medical' }),
          line({ lineId: 'sl-2', categoryId: 'c-personal', categoryName: 'Personal Care' }),
        ]}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={onSave}
      />
    );
    fireEvent.change(screen.getByLabelText('Amount for line 1'), { target: { value: '462.36' } });
    fireEvent.change(screen.getByLabelText('Amount for line 2'), { target: { value: '-50' } });
    expect(screen.getByText('Balanced ✓')).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save split' });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledWith([
      expect.objectContaining({ lineId: 'sl-1', amount: -462360 }),
      expect.objectContaining({ lineId: 'sl-2', amount: 50000 }),
    ]);
  });

  it('removes a line and recomputes the remainder', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    fireEvent.click(screen.getByLabelText('Remove line 2'));
    expect(screen.queryByLabelText('Amount for line 2')).not.toBeInTheDocument();
    expect(screen.getByText('Remaining ₪112.36')).toBeInTheDocument();
  });

  it('discards the draft on Cancel', () => {
    const onCancel = vi.fn();
    const onSave = vi.fn();
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="p"
        onCancel={onCancel}
        onSave={onSave}
      />
    );
    fireEvent.change(screen.getByLabelText('Amount for line 1'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('renders amount inputs dir="ltr" next to a Hebrew category name', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={[
          line({ lineId: 'sl-1', amount: -300000, categoryId: 'c-med', categoryName: 'מכולת' }),
          line({
            lineId: 'sl-2',
            amount: -112360,
            categoryId: 'c-personal',
            categoryName: '🪥 Personal Care',
          }),
        ]}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByText('מכולת')).toBeInTheDocument();
    expect(screen.getByLabelText('Amount for line 1')).toHaveAttribute('dir', 'ltr');
  });

  it('labels the remove-line button for screen readers', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    expect(screen.getByLabelText('Remove line 1')).toBeInTheDocument();
    expect(screen.getByLabelText('Remove line 2')).toBeInTheDocument();
  });

  it('announces the remainder via aria-live polite', () => {
    const { container } = renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    const live = container.querySelector('[aria-live="polite"]');
    expect(live).toBeTruthy();
    expect(live).toHaveTextContent('Balanced ✓');
  });

  it('rounds a three-decimal entry to the nearest agora on blur', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    const input = screen.getByLabelText('Amount for line 1');
    fireEvent.change(input, { target: { value: '300.456' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('300.46');
  });

  it('parses a pasted ₪1,234.50 amount', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    const input = screen.getByLabelText('Amount for line 1');
    fireEvent.change(input, { target: { value: '₪1,234.50' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('1234.50');
  });

  it('parses a pasted U+2212 minus sign', () => {
    renderRow(
      <SplitEditorRow
        totalMilli={TOTAL_MILLI}
        initialLines={balancedTwoLines}
        categories={categories}
        payeeName="p"
        onCancel={vi.fn()}
        onSave={vi.fn()}
      />
    );
    const input = screen.getByLabelText('Amount for line 2');
    fireEvent.change(input, { target: { value: '−50' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('-50.00');
  });

  describe('DOM identity', () => {
    it('does not carry data-row-id, using data-split-editor-for instead', () => {
      const { container } = renderRow(
        <SplitEditorRow
          totalMilli={TOTAL_MILLI}
          initialLines={balancedTwoLines}
          categories={categories}
          payeeName="p"
          onCancel={vi.fn()}
          onSave={vi.fn()}
        />
      );
      const tr = container.querySelector('tr');
      expect(tr).not.toHaveAttribute('data-row-id');
      expect(tr).toHaveAttribute('data-split-editor-for');
      expect(tr?.className).not.toMatch(/row-confidence-/);
    });

    it('spans 9 columns by default', () => {
      const { container } = renderRow(
        <SplitEditorRow
          totalMilli={TOTAL_MILLI}
          initialLines={balancedTwoLines}
          categories={categories}
          payeeName="p"
          onCancel={vi.fn()}
          onSave={vi.fn()}
        />
      );
      expect(container.querySelector('td')).toHaveAttribute('colspan', '9');
    });

    it('honors a custom colSpan', () => {
      const { container } = renderRow(
        <SplitEditorRow
          totalMilli={TOTAL_MILLI}
          initialLines={balancedTwoLines}
          categories={categories}
          payeeName="p"
          colSpan={7}
          onCancel={vi.fn()}
          onSave={vi.fn()}
        />
      );
      expect(container.querySelector('td')).toHaveAttribute('colspan', '7');
    });
  });

  describe('keyboard containment', () => {
    it('stops row-navigation keys from bubbling to a window listener', () => {
      const windowHandler = vi.fn();
      window.addEventListener('keydown', windowHandler);
      renderRow(
        <SplitEditorRow
          totalMilli={TOTAL_MILLI}
          initialLines={balancedTwoLines}
          categories={categories}
          payeeName="p"
          onCancel={vi.fn()}
          onSave={vi.fn()}
        />
      );
      const save = screen.getByRole('button', { name: 'Save split' });
      for (const key of [' ', 'Enter', 'x', 'j', 'k', 'e', 'ArrowUp', 'ArrowDown']) {
        fireEvent.keyDown(save, { key });
      }
      expect(windowHandler).not.toHaveBeenCalled();
      window.removeEventListener('keydown', windowHandler);
    });

    it('cancels via Escape from within the editor, without bubbling further', () => {
      const onCancel = vi.fn();
      const windowHandler = vi.fn();
      window.addEventListener('keydown', windowHandler);
      renderRow(
        <SplitEditorRow
          totalMilli={TOTAL_MILLI}
          initialLines={balancedTwoLines}
          categories={categories}
          payeeName="p"
          onCancel={onCancel}
          onSave={vi.fn()}
        />
      );
      fireEvent.keyDown(screen.getByRole('button', { name: 'Save split' }), { key: 'Escape' });
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(windowHandler).not.toHaveBeenCalled();
      window.removeEventListener('keydown', windowHandler);
    });
  });

  describe('aria', () => {
    it('groups the editor under the visible heading', () => {
      renderRow(
        <SplitEditorRow
          totalMilli={TOTAL_MILLI}
          initialLines={balancedTwoLines}
          categories={categories}
          payeeName="p"
          onCancel={vi.fn()}
          onSave={vi.fn()}
        />
      );
      const group = screen.getByRole('group');
      const heading = screen.getByText('Split ₪412.36 across categories');
      expect(group).toHaveAttribute('aria-labelledby', heading.id);
    });
  });
});

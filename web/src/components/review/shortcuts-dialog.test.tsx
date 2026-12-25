// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ShortcutsDialog } from './shortcuts-dialog';

afterEach(() => cleanup());

describe('ShortcutsDialog', () => {
  it('lists the review keyboard shortcuts when open', () => {
    render(<ShortcutsDialog open={true} onOpenChange={vi.fn()} />);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Keyboard shortcuts')).toBeInTheDocument();
    expect(screen.getByText('Open category picker')).toBeInTheDocument();
    expect(screen.getByText('Edit payee')).toBeInTheDocument();
    expect(screen.getByText('Edit memo')).toBeInTheDocument();
    expect(screen.getByText('Make transfer')).toBeInTheDocument();
    expect(screen.getByText('Open split editor')).toBeInTheDocument();
    expect(screen.getByText('Show keyboard shortcuts')).toBeInTheDocument();
  });

  it('closes on Escape', () => {
    const onOpenChange = vi.fn();
    render(<ShortcutsDialog open={true} onOpenChange={onOpenChange} />);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

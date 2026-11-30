import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import type { KeyboardEvent } from 'react';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Keep Space/Enter on a per-row action button from also reaching the global
 * keyboard-nav handler (which would toggle the j/k-focused row). The button's
 * own native activation still fires.
 */
export function stopRowKeys(e: KeyboardEvent) {
  if (e.key === ' ' || e.key === 'Enter') e.stopPropagation();
}

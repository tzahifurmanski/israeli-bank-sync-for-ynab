import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';

/**
 * Theme parity / contract guard for the foundation re-skin.
 *
 * The web components consume semantic design tokens (e.g. `bg-surface`,
 * `text-text-primary`) and a handful of custom classes (`row-confidence-*`,
 * `row-pending-update`, `animate-highlight`). Replacing `globals.css` must NOT
 * drop any token/class the markup relies on. This test reads the LIVE
 * `web/src/app/globals.css` and asserts:
 *   1. (regression) every semantic `--color-*` token the old foundation defined
 *      still exists — the components were built against these names.
 *   2. (regression) every custom class consumed by components still exists.
 *   3. (re-skin invariants) the file is the NEW Indigo/OKLCH system with the
 *      reduced-motion guard — these are FALSE for the old hex/Inter file, so the
 *      suite is genuinely red before the swap and green after.
 *
 * Pure fs read of repo files — no browser, no Next build. Run via `npm run test:sync`.
 */

const GLOBALS_CSS = path.join(process.cwd(), 'web', 'src', 'app', 'globals.css');

function readGlobals(): string {
  return fs.readFileSync(GLOBALS_CSS, 'utf8');
}

/**
 * Semantic `--color-*` tokens defined by the pre-re-skin foundation. The
 * components/Tailwind utilities reference these names, so the re-skinned file
 * MUST remain a superset. Snapshot — do not shrink without auditing consumers.
 */
const REQUIRED_COLOR_TOKENS: readonly string[] = [
  '--color-background',
  '--color-foreground',
  '--color-surface',
  '--color-surface-raised',
  '--color-border',
  '--color-input',
  '--color-ring',
  '--color-text-primary',
  '--color-text-secondary',
  '--color-text-muted',
  '--color-primary',
  '--color-primary-foreground',
  '--color-primary-ghost',
  '--color-secondary',
  '--color-secondary-foreground',
  '--color-muted',
  '--color-muted-foreground',
  '--color-accent',
  '--color-accent-foreground',
  '--color-popover',
  '--color-popover-foreground',
  '--color-card',
  '--color-card-foreground',
  '--color-destructive',
  '--color-destructive-foreground',
  '--color-success',
  '--color-warning',
  '--color-error',
  '--color-info',
];

/** Custom (non-Tailwind) classes referenced directly by component markup. */
const REQUIRED_CUSTOM_CLASSES: readonly string[] = [
  'row-confidence-high',
  'row-confidence-medium',
  'row-confidence-low',
  'row-confidence-none',
  'row-pending-update',
  'animate-highlight',
];

describe('globals.css — token & class parity (regression guard)', () => {
  it('defines every semantic --color-* token the components consume', () => {
    const css = readGlobals();
    const missing = REQUIRED_COLOR_TOKENS.filter((token) => !new RegExp(`${token}\\s*:`).test(css));
    expect(missing).toEqual([]);
  });

  it('defines every custom class the components reference', () => {
    const css = readGlobals();
    const missing = REQUIRED_CUSTOM_CLASSES.filter((cls) => !css.includes(`.${cls}`));
    expect(missing).toEqual([]);
  });

  it('keeps the row-highlight keyframes, and ships one light theme with no unused dark block', () => {
    const css = readGlobals();
    expect(/@keyframes\s+highlight-fade/.test(css)).toBe(true);
    // Nothing ever set the `dark` class (DECISIONS #142): a block for it is dead code that drifts.
    expect(/\.dark\s*\{/.test(css)).toBe(false);
  });

  it('ties the dark: variant to a class, so OS dark mode never restyles a component', () => {
    // Tailwind v4's default `dark:` is `prefers-color-scheme: dark`; the vendored shadcn
    // components carry `dark:` utilities that would then fire against the light tokens.
    const css = readGlobals();
    expect(css).toMatch(/^@custom-variant dark \(&:where\(\.dark, \.dark \*\)\);$/m);
    expect(css).not.toMatch(/prefers-color-scheme:\s*dark/);
  });
});

describe('globals.css — re-skin invariants (red before swap, green after)', () => {
  it('uses the OKLCH color system', () => {
    expect(/oklch\(/i.test(readGlobals())).toBe(true);
  });

  it('adds the Indigo brand depth tokens (primary-strong / primary-soft-2)', () => {
    const css = readGlobals();
    expect(/--color-primary-strong\s*:/.test(css)).toBe(true);
    expect(/--color-primary-soft-2\s*:/.test(css)).toBe(true);
  });

  it('honors prefers-reduced-motion (D1 accessibility guard)', () => {
    expect(/@media[^{]*prefers-reduced-motion\s*:\s*reduce/.test(readGlobals())).toBe(true);
  });
});

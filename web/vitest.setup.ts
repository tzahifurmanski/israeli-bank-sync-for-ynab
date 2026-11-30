import * as jestDomMatchers from '@testing-library/jest-dom/matchers';
import type { TestingLibraryMatchers } from '@testing-library/jest-dom/matchers';
import { afterEach, expect } from 'vitest';

// Registered by hand instead of `import '@testing-library/jest-dom/vitest'`: that entry does
// `import { expect } from 'vitest'` from jest-dom's own location — the ROOT node_modules —
// while npm nests Vitest 5 under web/node_modules (its magic-string 1.x clashes with the root
// copy Tailwind uses). It therefore extends a different `expect` (runtime: "Invalid Chai
// property: toBeInTheDocument") and augments a module it cannot see (types). Its typings also
// target Vitest 4's `Assertion<T>`; Vitest 5's extension point is `Matchers<R, T>`.
// Revert to the one-line import once jest-dom ships Vitest 5 support.
expect.extend(jestDomMatchers);

declare module 'vitest' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unused-vars -- declaration merging; T is required to match Vitest's own parameter list
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors jest-dom's own declaration
    extends TestingLibraryMatchers<any, R> {}
}

// jsdom lacks a few DOM APIs that Radix UI (Popover/Tooltip/Checkbox) touches.
// Provide minimal no-op polyfills so review-row components render in tests.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver ??= ResizeObserverStub as unknown as typeof ResizeObserver;

if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
}

// jsdom quirk: when the focused element is removed (a closed dialog's button, anything
// `cleanup()` unmounts), jsdom remembers the *Document* as last focused, so the next focus()
// fires `blur` on window — and Radix Select closes itself on a window blur, so a dropdown
// opened later never opens. Browsers don't do this. Focusing and blurring a throwaway element
// resets jsdom to "nothing focused". Setup-file hooks run after each test file's own
// afterEach (Vitest's hook order is a stack), so this sees the post-cleanup DOM.
afterEach(() => {
  if (typeof document === 'undefined') return; // node-environment files (the default)
  const probe = document.createElement('button');
  document.body.append(probe);
  probe.focus();
  probe.blur();
  probe.remove();
});

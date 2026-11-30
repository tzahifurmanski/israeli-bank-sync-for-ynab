import { createElement, type ReactNode } from 'react';

/**
 * `vi.mock('next/link', () => import('@/test-support/next-link-stub'))` — `next/link` needs the
 * app-router context to render, so component tests stub it. This module IS the mock (its default
 * export stands in for `Link`): a plain anchor that forwards every prop. One copy instead of one
 * per test file — the four copies that existed had already drifted on whether `...rest` was
 * forwarded.
 */
export default function NextLinkStub({
  href,
  children,
  ...rest
}: { href: string; children?: ReactNode } & Record<string, unknown>) {
  return createElement('a', { href, ...rest }, children);
}

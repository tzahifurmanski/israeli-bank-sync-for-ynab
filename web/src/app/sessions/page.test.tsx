// @vitest-environment jsdom
import { Profiler } from 'react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, cleanup } from '@testing-library/react';
import { useSessionStore } from '@/stores/session-store';
import { resetSessionStore } from '@/stores/test-support/session-store';
import Sessions from './page';

// next/link needs the app-router context to render; stub it to a plain anchor.
vi.mock('next/link', () => import('@/test-support/next-link-stub'));

beforeEach(() => {
  resetSessionStore();
  global.fetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => [],
  })) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('/sessions page', () => {
  it('says to sync from the dashboard, with a link to it, when there are no sessions', async () => {
    render(<Sessions />);
    const heading = await screen.findByText('No sync sessions yet');

    const link = screen.getByRole('link', { name: 'dashboard' });
    expect(link.getAttribute('href')).toBe('/');
    expect(heading.nextElementSibling?.textContent).toBe(
      'Run a bank sync from the dashboard to create a review session'
    );
  });

  // The page destructured the WHOLE store (`useSessionStore()`), so every store change —
  // a search keystroke on another screen, a row toggle — re-rendered it. Three selectors now.
  it('does not re-render when an unrelated store slice changes', async () => {
    let renders = 0;
    render(
      <Profiler id="sessions" onRender={() => void renders++}>
        <Sessions />
      </Profiler>
    );
    await screen.findByText('No sync sessions yet'); // fetchSessions settled
    const before = renders;

    act(() => useSessionStore.getState().setSearch('unrelated'));

    expect(renders).toBe(before);
  });
});

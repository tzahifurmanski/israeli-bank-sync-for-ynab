// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import {
  YnabAcknowledgementGate,
  ACKNOWLEDGEMENT_REQUEST_TIMEOUT_MS,
} from './ynab-acknowledgement-gate';
import { DemoModeProvider } from '@/lib/demo-context';
import { YNAB_THIRD_PARTY_ACKNOWLEDGEMENT, YNAB_TERMS_URL } from '@sync/product';

const HASH = 'c'.repeat(64);

interface Reply {
  ok: boolean;
  body: unknown;
}

/** Stubs fetch for `/api/acknowledgement`: GET replies in order, POST with `post`. */
function stubFetch(gets: Reply[], post: Reply = { ok: true, body: { acknowledged: true } }) {
  const calls: { method: string; body?: unknown }[] = [];
  let next = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      expect(String(input)).toBe('/api/acknowledgement');
      const method = init?.method ?? 'GET';
      calls.push({
        method,
        ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}),
      });
      const reply = method === 'POST' ? post : (gets[Math.min(next++, gets.length - 1)] as Reply);
      return { ok: reply.ok, json: async () => reply.body } as unknown as Response;
    })
  );
  return calls;
}

function renderGate(demo = false) {
  return render(
    <DemoModeProvider value={demo}>
      <YnabAcknowledgementGate>
        <p>the app</p>
      </YnabAcknowledgementGate>
    </DemoModeProvider>
  );
}

/**
 * Stubs fetch so the given method never answers (the other GET answers "needed"). Returns the
 * signals each hanging request was given, to prove the gate aborts it.
 */
function stubHangingFetch(hangs: 'GET' | 'POST') {
  const signals: AbortSignal[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === hangs) {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>(() => {});
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ acknowledged: false, textSha256: HASH }),
      } as unknown as Response);
    })
  );
  return signals;
}

/** Runs the fake clock forward and lets React settle what that resolved. */
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("YnabAcknowledgementGate: YNAB's third-party notice (DECISIONS #158)", () => {
  it('blocks the app with the notice word for word until "I understand" is clicked', async () => {
    const calls = stubFetch([{ ok: true, body: { acknowledged: false, textSha256: HASH } }]);
    renderGate();

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(YNAB_THIRD_PARTY_ACKNOWLEDGEMENT);
    expect(screen.getByRole('link', { name: /Terms of Service/ }).getAttribute('href')).toBe(
      YNAB_TERMS_URL
    );
    expect(screen.queryByText('the app')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'I understand' }));

    await screen.findByText('the app');
    expect(screen.queryByRole('dialog')).toBeNull();
    // The POST carries the hash the GET gave: the tab acknowledges the text it showed.
    expect(calls).toEqual([{ method: 'GET' }, { method: 'POST', body: { textSha256: HASH } }]);
  });

  it('renders the app at once when the notice is already acknowledged', async () => {
    stubFetch([{ ok: true, body: { acknowledged: true, textSha256: HASH } }]);
    renderGate();
    await screen.findByText('the app');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a refused POST (the notice changed) asks again and shows the new notice, not the app', async () => {
    const calls = stubFetch(
      [
        { ok: true, body: { acknowledged: false, textSha256: HASH } },
        { ok: true, body: { acknowledged: false, textSha256: 'd'.repeat(64) } },
      ],
      { ok: false, body: { error: 'The notice has changed; read it again' } }
    );
    renderGate();

    fireEvent.click(await screen.findByRole('button', { name: 'I understand' }));

    await waitFor(() => expect(calls.length).toBe(3));
    expect(screen.queryByText('the app')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'I understand' }));
    await waitFor(() =>
      expect(calls[3]).toEqual({ method: 'POST', body: { textSha256: 'd'.repeat(64) } })
    );
  });

  it('a failed check shows fixed text and a retry, never the app or the server message', async () => {
    stubFetch([
      { ok: false, body: { error: 'SECRET_SERVER_DETAIL' } },
      { ok: true, body: { acknowledged: true, textSha256: HASH } },
    ]);
    renderGate();

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not reach the app to check this. Try again.'
    );
    expect(document.body.textContent).not.toContain('SECRET_SERVER_DETAIL');
    expect(screen.queryByText('the app')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('the app');
  });

  it('a check that never answers ends on the failure text and its retry, not a blank page', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals = stubHangingFetch('GET');
    renderGate();

    await advance(ACKNOWLEDGEMENT_REQUEST_TIMEOUT_MS - 1);
    expect(screen.queryByRole('dialog')).toBeNull();

    await advance(1);
    expect(screen.getByRole('alert').textContent).toBe(
      'Could not reach the app to check this. Try again.'
    );
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByText('the app')).toBeNull();
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it('a check whose body never arrives ends on the failure text too, not a blank page', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: unknown, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        // The headers arrive; the body never does.
        return Promise.resolve({
          ok: true,
          json: () => new Promise<unknown>(() => {}),
        } as unknown as Response);
      })
    );
    renderGate();

    await advance(ACKNOWLEDGEMENT_REQUEST_TIMEOUT_MS);
    expect(screen.getByRole('alert').textContent).toBe(
      'Could not reach the app to check this. Try again.'
    );
    expect(screen.queryByText('the app')).toBeNull();
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it('an "I understand" that never answers ends on the failure text, not a disabled button', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals = stubHangingFetch('POST');
    renderGate();
    await advance(0);

    fireEvent.click(screen.getByRole('button', { name: 'I understand' }));
    await advance(ACKNOWLEDGEMENT_REQUEST_TIMEOUT_MS);

    expect(screen.getByRole('alert').textContent).toBe(
      'Could not reach the app to check this. Try again.'
    );
    expect(screen.queryByRole('button', { name: 'I understand' })).toBeNull();
    expect(screen.queryByText('the app')).toBeNull();
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it('demo mode renders the app and fetches nothing', () => {
    const calls = stubFetch([{ ok: true, body: { acknowledged: false, textSha256: HASH } }]);
    renderGate(true);
    expect(screen.getByText('the app')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls).toEqual([]);
  });
});

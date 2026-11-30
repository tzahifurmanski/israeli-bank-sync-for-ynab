// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { TokenRefreshDialog } from './token-refresh-dialog';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

interface StubResponse {
  status: number;
  body: unknown;
}

/**
 * Route-keyed fetch stub with a QUEUE per endpoint: each call shifts the next
 * response (the last one repeats). Records every call's URL + parsed JSON body.
 */
function stubFetch(byUrl: Record<string, StubResponse[]>) {
  const calls: Array<{ url: string; body: unknown }> = [];
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const queue = byUrl[url] ?? [];
    const r = queue.length > 1 ? queue.shift()! : (queue[0] ?? { status: 500, body: {} });
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
    } as unknown as Response;
  });
  return calls;
}

const REQUEST_URL = '/api/onezero/otp/request';
const VERIFY_URL = '/api/onezero/otp/verify';

function renderOpen() {
  return render(<TokenRefreshDialog open onOpenChange={vi.fn()} />);
}

describe('TokenRefreshDialog', () => {
  it('requests a code on open (in-flight copy) and then shows the code input + hedged intro', async () => {
    // Never-resolving request first: assert the in-flight state.
    global.fetch = vi.fn(() => new Promise<Response>(() => {}));
    renderOpen();
    expect(await screen.findByText(/requesting a code/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/verification code/i)).toBeNull();
    cleanup();

    stubFetch({ [REQUEST_URL]: [{ status: 200, body: { flowId: 'f1' } }] });
    renderOpen();
    expect(await screen.findByLabelText(/verification code/i)).toBeInTheDocument();
    expect(screen.getByText(/phone call with the code/i)).toBeInTheDocument();
    // Task-2 hedge: tokenExpired can also be a changed password — the intro must say so.
    // DECISIONS #94: one code buys the long-lived token — the intro must not promise a call per sync.
    expect(
      screen.getByText(/later syncs need no call.*the account password may have changed/i)
    ).toBeInTheDocument();
    expect(screen.queryByText(/every OneZero sync needs a new code/i)).toBeNull();
    // DECISIONS #100: one phone sign-in per account — the call signs the phone app out, and a
    // phone-app sign-in signs this app out. Said BEFORE the call is placed.
    expect(screen.getByText(/one phone sign-in per account/i)).toBeInTheDocument();
    expect(screen.getByText(/signs the OneZero phone app out/i)).toBeInTheDocument();
    expect(screen.getByText(/update it in 1Password/i)).toBeInTheDocument();
  });

  it('names the stored number it called by its last four digits (phoneHint)', async () => {
    stubFetch({ [REQUEST_URL]: [{ status: 200, body: { flowId: 'f1', phoneHint: '4567' } }] });
    renderOpen();

    expect(await screen.findByLabelText(/verification code/i)).toBeInTheDocument();
    expect(screen.getByText(/number ending 4567/i)).toBeInTheDocument();
  });

  it('without a phoneHint the code prompt names no number', async () => {
    stubFetch({ [REQUEST_URL]: [{ status: 200, body: { flowId: 'f1' } }] });
    renderOpen();

    expect(await screen.findByLabelText(/verification code/i)).toBeInTheDocument();
    expect(screen.queryByText(/number ending/i)).toBeNull();
  });

  it('a hint from an earlier request does not outlive a later request without one', async () => {
    stubFetch({
      [REQUEST_URL]: [
        { status: 200, body: { flowId: 'f1', phoneHint: '4567' } },
        { status: 200, body: { flowId: 'f2' } },
      ],
      [VERIFY_URL]: [{ status: 400, body: { errorKind: 'flowExpired', error: 'expired' } }],
    });
    renderOpen();

    const input = await screen.findByLabelText(/verification code/i);
    expect(screen.getByText(/number ending 4567/i)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: /verify code/i }));
    fireEvent.click(await screen.findByRole('button', { name: /request a new code/i }));

    expect(await screen.findByLabelText(/verification code/i)).toBeInTheDocument();
    expect(screen.queryByText(/number ending/i)).toBeNull();
  });

  it('badCode: shows an inline error and keeps the code input for a re-type', async () => {
    stubFetch({
      [REQUEST_URL]: [{ status: 200, body: { flowId: 'f1' } }],
      [VERIFY_URL]: [{ status: 400, body: { errorKind: 'badCode', error: 'nope' } }],
    });
    renderOpen();

    const input = await screen.findByLabelText(/verification code/i);
    fireEvent.change(input, { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: /verify code/i }));

    expect(await screen.findByText(/code was not accepted/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/verification code/i)).toBeInTheDocument();
  });

  it('missingPhone: shows the phone input, then re-requests WITH the phone and reaches code entry', async () => {
    const calls = stubFetch({
      [REQUEST_URL]: [
        { status: 400, body: { errorKind: 'missingPhone', error: 'no phone' } },
        { status: 200, body: { flowId: 'f1' } },
      ],
    });
    renderOpen();

    const phoneInput = await screen.findByLabelText(/phone number/i);
    fireEvent.change(phoneInput, { target: { value: '+15550001111' } });
    fireEvent.click(screen.getByRole('button', { name: /call me with a code/i }));

    expect(await screen.findByLabelText(/verification code/i)).toBeInTheDocument();
    const requestCalls = calls.filter((c) => c.url === REQUEST_URL);
    expect(requestCalls).toHaveLength(2);
    expect(requestCalls[0]?.body).toEqual({});
    expect(requestCalls[1]?.body).toEqual({ phone: '+15550001111' });
  });

  it('flowExpired: offers "Request a new code", which starts a fresh request', async () => {
    stubFetch({
      [REQUEST_URL]: [
        { status: 200, body: { flowId: 'f1' } },
        { status: 200, body: { flowId: 'f2' } },
      ],
      [VERIFY_URL]: [{ status: 400, body: { errorKind: 'flowExpired', error: 'expired' } }],
    });
    renderOpen();

    fireEvent.change(await screen.findByLabelText(/verification code/i), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: /verify code/i }));

    const retry = await screen.findByRole('button', { name: /request a new code/i });
    expect(screen.getByText(/code request expired/i)).toBeInTheDocument();
    fireEvent.click(retry);
    expect(await screen.findByLabelText(/verification code/i)).toBeInTheDocument();
  });

  it('request failure (502): shows the error with a Try again retry', async () => {
    stubFetch({
      [REQUEST_URL]: [
        { status: 502, body: { error: 'POST /otp/prepare failed: 500' } },
        { status: 200, body: { flowId: 'f1' } },
      ],
    });
    renderOpen();

    expect(await screen.findByText(/otp\/prepare failed/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByLabelText(/verification code/i)).toBeInTheDocument();
  });

  it('successful verify shows the success copy (persisted)', async () => {
    stubFetch({
      [REQUEST_URL]: [{ status: 200, body: { flowId: 'f1' } }],
      [VERIFY_URL]: [{ status: 200, body: { ok: true, persisted: true, reusable: true } }],
    });
    renderOpen();

    fireEvent.change(await screen.findByLabelText(/verification code/i), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: /verify code/i }));

    expect(await screen.findByText(/token saved — run the sync again/i)).toBeInTheDocument();
    expect(screen.queryByText(/1Password save is still pending/i)).toBeNull();
    expect(screen.queryByText(/good for one sync only/i)).toBeNull();
  });

  it('reusable:false says the saved token is good for one sync only', async () => {
    stubFetch({
      [REQUEST_URL]: [{ status: 200, body: { flowId: 'f1' } }],
      [VERIFY_URL]: [{ status: 200, body: { ok: true, persisted: true, reusable: false } }],
    });
    renderOpen();

    fireEvent.change(await screen.findByLabelText(/verification code/i), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: /verify code/i }));

    expect(await screen.findByText(/token saved/i)).toBeInTheDocument();
    expect(screen.getByText(/good for one sync only/i)).toBeInTheDocument();
  });

  it('with onSyncAgain, success offers "Sync again", which closes the dialog and re-runs', async () => {
    stubFetch({
      [REQUEST_URL]: [{ status: 200, body: { flowId: 'f1' } }],
      [VERIFY_URL]: [{ status: 200, body: { ok: true, persisted: true, reusable: true } }],
    });
    const onOpenChange = vi.fn();
    const onSyncAgain = vi.fn();
    render(<TokenRefreshDialog open onOpenChange={onOpenChange} onSyncAgain={onSyncAgain} />);

    fireEvent.change(await screen.findByLabelText(/verification code/i), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: /verify code/i }));
    fireEvent.click(await screen.findByRole('button', { name: /sync again/i }));

    expect(onSyncAgain).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('without onSyncAgain, success keeps the plain Done button', async () => {
    stubFetch({
      [REQUEST_URL]: [{ status: 200, body: { flowId: 'f1' } }],
      [VERIFY_URL]: [{ status: 200, body: { ok: true, persisted: true, reusable: true } }],
    });
    renderOpen();

    fireEvent.change(await screen.findByLabelText(/verification code/i), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: /verify code/i }));

    expect(await screen.findByRole('button', { name: /^done$/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sync again/i })).toBeNull();
  });

  it('persisted:false adds the pending-1Password-save note to the success copy', async () => {
    stubFetch({
      [REQUEST_URL]: [{ status: 200, body: { flowId: 'f1' } }],
      [VERIFY_URL]: [{ status: 200, body: { ok: true, persisted: false, reusable: true } }],
    });
    renderOpen();

    fireEvent.change(await screen.findByLabelText(/verification code/i), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: /verify code/i }));

    expect(await screen.findByText(/token saved/i)).toBeInTheDocument();
    expect(screen.getByText(/1Password save is still pending/i)).toBeInTheDocument();
  });

  it('429 throttle: surfaces the server message like a request failure, with Try again', async () => {
    stubFetch({
      [REQUEST_URL]: [
        { status: 429, body: { error: 'Please wait before requesting another code.' } },
        { status: 200, body: { flowId: 'f1' } },
      ],
    });
    renderOpen();

    expect(await screen.findByText(/please wait before requesting/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByLabelText(/verification code/i)).toBeInTheDocument();
  });

  it('discards a stale in-flight request response after close→reopen (epoch guard)', async () => {
    let resolveFirst!: (r: Response) => void;
    let call = 0;
    global.fetch = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise<Response>((r) => {
          resolveFirst = r;
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ flowId: 'f2' }),
      } as unknown as Response);
    });

    const onOpenChange = vi.fn();
    const { rerender } = render(<TokenRefreshDialog open onOpenChange={onOpenChange} />);
    expect(await screen.findByText(/requesting a code/i)).toBeInTheDocument();

    // Close and reopen while the FIRST request is still in flight — the reopen
    // starts a second request that resolves immediately with a fresh flow.
    rerender(<TokenRefreshDialog open={false} onOpenChange={onOpenChange} />);
    rerender(<TokenRefreshDialog open onOpenChange={onOpenChange} />);
    expect(await screen.findByLabelText(/verification code/i)).toBeInTheDocument();

    // The superseded first request finally fails — it must be discarded, not
    // clobber the newer enterCode state with a requestFailed error.
    await act(async () => {
      resolveFirst({
        ok: false,
        status: 502,
        json: async () => ({ error: 'stale failure' }),
      } as unknown as Response);
    });
    expect(screen.queryByText(/stale failure/i)).toBeNull();
    expect(screen.getByLabelText(/verification code/i)).toBeInTheDocument();
  });
});

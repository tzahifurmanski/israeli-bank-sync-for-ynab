'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, PhoneCall } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiFetch, failureText } from '@/lib/api-fetch';
import {
  OTP_CODE_MIN_LENGTH,
  type OtpErrorResponse,
  type OtpRequestResponse,
  type OtpVerifyResponse,
} from '@/lib/onezero-otp-api';

/**
 * In-app OneZero long-term-token refresh.
 *
 * Opens → immediately POSTs `/api/onezero/otp/request` (which places a phone
 * call with the code) → the user types the code → POST `/api/onezero/otp/verify`
 * saves the fresh token into the credential bundle. First run ever may need the
 * phone number captured (`errorKind: 'missingPhone'`); after that the stored number is
 * called without asking, and the code prompt names it by its last four digits
 * (`phoneHint`). A rejected code keeps the server-side flow alive so re-typing just works.
 *
 * On success, `onSyncAgain` (when given) turns the dialog's close into a re-run:
 * the fresh token is already in the in-memory credential store, so the next job
 * uses it without a reload.
 *
 * Secrets never reach this component: the server returns only a `flowId` (plus, for a
 * stored number, its last four digits) and `{ ok, persisted, reusable }` — no otpContext, no token,
 * never a whole phone number.
 */

type Phase =
  | 'requesting' // request POST in flight
  | 'needPhone' // store has no phone yet — capture it (first run)
  | 'enterCode' // code input shown
  | 'verifying' // verify POST in flight
  | 'expired' // flow TTL elapsed — offer a fresh request
  | 'requestFailed' // request POST failed (identity API / server unreachable)
  | 'success';

export function TokenRefreshDialog({
  open,
  onOpenChange,
  onSyncAgain,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSyncAgain?: (() => void) | undefined;
}) {
  const [phase, setPhase] = useState<Phase>('requesting');
  // The pending code request: its id for the verify step and, when the server called the
  // STORED number, that number's last four digits (never the whole number).
  const [flow, setFlow] = useState<{ id: string; phoneHint?: string } | null>(null);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  // What the verify route reported about the saved token; read only in the success phase.
  const [saved, setSaved] = useState({ persisted: true, reusable: true });

  // Generation guard: each request/verify bumps the epoch and captures it; a
  // response whose epoch is no longer current belongs to a SUPERSEDED action
  // (the dialog was closed and reopened, or a newer request started) and is
  // discarded instead of clobbering the newer state.
  const epochRef = useRef(0);

  const requestCode = useCallback(async (phoneArg?: string) => {
    const epoch = ++epochRef.current;
    setPhase('requesting');
    setError(null);
    setCode('');
    setFlow(null);
    try {
      const res = await apiFetch('/api/onezero/otp/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(phoneArg ? { phone: phoneArg } : {}),
      });
      // silent-ok: an answer that is not JSON has no text; failureText words it from the status.
      const body = (await res.json().catch(() => ({}))) as Partial<
        OtpRequestResponse & OtpErrorResponse
      >;
      if (epoch !== epochRef.current) return; // superseded — discard
      if (res.ok && typeof body.flowId === 'string') {
        setFlow({
          id: body.flowId,
          ...(typeof body.phoneHint === 'string' ? { phoneHint: body.phoneHint } : {}),
        });
        setPhase('enterCode');
        return;
      }
      if (body.errorKind === 'missingPhone') {
        setPhase('needPhone');
        return;
      }
      if (res.status === 400 && phoneArg) {
        // e.g. not E.164 — stay on the phone form with the server's message.
        setPhase('needPhone');
        setError(body.error ?? 'Invalid phone number');
        return;
      }
      setPhase('requestFailed');
      setError(failureText(res, body.error, 'Could not request a code'));
    } catch {
      if (epoch !== epochRef.current) return; // silent-ok: superseded — discard
      setPhase('requestFailed');
      setError('Could not reach the server — try again');
    }
  }, []);

  // Kick off the request the moment the dialog opens (not on every render while open).
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {
      setPhone('');
      void requestCode();
    }
    wasOpen.current = open;
  }, [open, requestCode]);

  const verifyCode = async () => {
    if (!flow) return;
    const epoch = ++epochRef.current;
    setPhase('verifying');
    setError(null);
    try {
      const res = await apiFetch('/api/onezero/otp/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowId: flow.id, otpCode: code.trim() }),
      });
      // silent-ok: an answer that is not JSON has no text; failureText words it from the status.
      const body = (await res.json().catch(() => ({}))) as Partial<
        OtpVerifyResponse & OtpErrorResponse
      >;
      if (epoch !== epochRef.current) return; // superseded — discard
      if (res.ok && body.ok) {
        setSaved({ persisted: body.persisted !== false, reusable: body.reusable !== false });
        setPhase('success');
        return;
      }
      if (body.errorKind === 'flowExpired') {
        setFlow(null);
        setPhase('expired');
        return;
      }
      // badCode and transient failures both land back on the input — the
      // server keeps the flow alive in every non-success case.
      setPhase('enterCode');
      setError(
        body.errorKind === 'badCode'
          ? 'That code was not accepted — check it and try again.'
          : failureText(res, body.error, 'Verification failed')
      );
    } catch {
      if (epoch !== epochRef.current) return; // silent-ok: superseded — discard
      setPhase('enterCode');
      setError('Could not reach the server — try again.');
    }
  };

  const retryRequest = () => void requestCode(phone.trim() || undefined);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Refresh OneZero token</DialogTitle>
          <DialogDescription>
            OneZero confirms this app with a code by phone. The app then keeps OneZero&apos;s
            long-lived token, so later syncs need no call. OneZero allows one phone sign-in per
            account, so this signs the OneZero phone app out, and signing in there again signs this
            app out. If a fresh code doesn&apos;t fix it, the account password may have changed —
            update it in 1Password and reload credentials.
          </DialogDescription>
        </DialogHeader>

        {phase === 'requesting' && (
          <div className="flex items-center gap-3 text-sm text-text-secondary">
            <Loader2 className="size-4 animate-spin" />
            Requesting a code — you&apos;ll receive a phone call…
          </div>
        )}

        {phase === 'needPhone' && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void requestCode(phone.trim());
            }}
          >
            <p className="text-sm text-text-secondary">
              No phone number is stored for OneZero yet. Enter the number that should receive the
              verification call (it&apos;s saved only after the code checks out):
            </p>
            <Input
              aria-label="Phone number"
              type="tel"
              placeholder="+972501234567"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              autoFocus
            />
            {error && <p className="text-sm text-error">{error}</p>}
            <DialogFooter>
              <Button type="submit" disabled={phone.trim() === ''}>
                <PhoneCall className="size-4" /> Call me with a code
              </Button>
            </DialogFooter>
          </form>
        )}

        {(phase === 'enterCode' || phase === 'verifying') && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void verifyCode();
            }}
          >
            <p className="text-sm text-text-secondary">
              You&apos;ll receive a phone call with the code
              {flow?.phoneHint ? ` at the number ending ${flow.phoneHint}` : ''}. Enter it below.
            </p>
            <Input
              aria-label="Verification code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="Code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={phase === 'verifying'}
              autoFocus
            />
            {error && <p className="text-sm text-error">{error}</p>}
            <DialogFooter>
              <Button
                type="submit"
                disabled={phase === 'verifying' || code.trim().length < OTP_CODE_MIN_LENGTH}
              >
                {phase === 'verifying' && <Loader2 className="size-4 animate-spin" />}
                {phase === 'verifying' ? 'Verifying…' : 'Verify code'}
              </Button>
            </DialogFooter>
          </form>
        )}

        {phase === 'expired' && (
          <div className="space-y-3">
            <p className="text-sm text-error">The code request expired.</p>
            <DialogFooter>
              <Button onClick={retryRequest}>Request a new code</Button>
            </DialogFooter>
          </div>
        )}

        {phase === 'requestFailed' && (
          <div className="space-y-3">
            {error && <p className="text-sm text-error">{error}</p>}
            <DialogFooter>
              <Button onClick={retryRequest}>Try again</Button>
            </DialogFooter>
          </div>
        )}

        {phase === 'success' && (
          <div className="space-y-3">
            <div className="flex items-start gap-3 text-sm">
              <CheckCircle2 className="mt-0.5 size-[18px] shrink-0 text-[color:var(--pos-ink)]" />
              <div className="space-y-1">
                <p className="font-semibold">
                  {onSyncAgain
                    ? 'Token saved — sync OneZero again to fetch its transactions.'
                    : 'Token saved — run the sync again.'}
                </p>
                {!saved.reusable && (
                  <p className="text-text-secondary">
                    This token is good for one sync only: OneZero did not hand out its long-lived
                    token this time, so the sync after the next one will ask for a new code.
                  </p>
                )}
                {!saved.persisted && (
                  <p className="text-text-secondary">
                    The 1Password save is still pending — the app keeps the new token in memory, and
                    you can finish saving it from the &quot;Retry save&quot; banner.
                  </p>
                )}
              </div>
            </div>
            <DialogFooter>
              {onSyncAgain ? (
                <>
                  <Button variant="outline" onClick={() => onOpenChange(false)}>
                    Close
                  </Button>
                  <Button
                    onClick={() => {
                      onOpenChange(false);
                      onSyncAgain();
                    }}
                  >
                    Sync again
                  </Button>
                </>
              ) : (
                <Button onClick={() => onOpenChange(false)}>Done</Button>
              )}
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

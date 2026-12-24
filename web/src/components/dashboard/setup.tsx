'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { apiFetch, failureText } from '@/lib/api-fetch';
import { formatCheckMessage, type NamedResult } from '../../../../src/launcher/doctor';

const statusColor = {
  ok: 'text-[color:var(--pos-ink)]',
  warning: 'text-[color:var(--warn-ink)]',
  problem: 'font-semibold text-[color:var(--neg-ink)]',
};

class SetupError extends Error {}

function setupFailure(failure: unknown): string {
  return failure instanceof SetupError ? failure.message : 'Couldn’t load setup checks.';
}

async function loadChecks(passwordOnly: boolean, signal?: AbortSignal): Promise<NamedResult[]> {
  const response = await apiFetch('/api/setup', {
    cache: 'no-store',
    ...(signal ? { signal } : {}),
    headers: passwordOnly ? { 'X-Check-1Password': '1' } : {},
  });
  if (!response.ok) throw new SetupError(failureText(response, null, 'Couldn’t load setup checks'));
  const { results } = (await response.json()) as { results: NamedResult[] };
  if (!Array.isArray(results) || results.length === 0) {
    throw new SetupError(failureText(response, null, 'No setup checks returned'));
  }
  return results;
}

export function Setup({
  children,
  onBack,
  backLabel = 'Back to dashboard',
}: {
  children?: React.ReactNode;
  onBack?: (() => void) | undefined;
  backLabel?: string;
}) {
  const [checks, setChecks] = useState<NamedResult[]>([]);
  const [checkingPassword, setCheckingPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void loadChecks(false, controller.signal).then(
      (results) => {
        if (!controller.signal.aborted) setChecks(results);
      },
      (failure: unknown) => {
        // silent-ok: cleanup aborted this request because its Setup view was dismissed or remounted.
        if (!controller.signal.aborted) setError(setupFailure(failure));
      }
    );
    return () => controller.abort();
  }, []);

  async function checkPassword() {
    setCheckingPassword(true);
    setError(null);
    try {
      const [password] = await loadChecks(true);
      if (password) {
        setChecks((rows) => rows.map((row) => (row.name === password.name ? password : row)));
      }
    } catch (failure) {
      setError(setupFailure(failure));
    } finally {
      setCheckingPassword(false);
    }
  }

  const showPasswordCheck = checks.some(
    (check) => check.name === '1Password' && check.skipped !== 'demo mode'
  );

  return (
    <div className="mx-auto max-w-[840px] px-7 py-10">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-3xl font-extrabold">Setup</h1>
        <div className="flex gap-4 text-sm font-semibold text-primary">
          {onBack && (
            <button type="button" onClick={onBack}>
              {backLabel}
            </button>
          )}
          {!onBack && (
            <Link href="/sessions" className="hover:underline">
              Sync sessions
            </Link>
          )}
        </div>
      </div>
      {children}
      <h2 className="mt-7 text-lg font-semibold">What a real sync needs</h2>
      <p className="mt-1 text-sm text-text-secondary">
        These checks run locally. They don’t sign in to your bank or YNAB.
      </p>
      {checks.length === 0 && !error && (
        <p role="status" className="mt-4">
          Checking this machine…
        </p>
      )}
      {checks.length > 0 && (
        <ul className="mt-4 divide-y divide-border rounded-2xl border border-border bg-surface px-5 text-sm leading-relaxed">
          {checks.map((check) => (
            <li
              key={check.name}
              aria-live={check.name === '1Password' ? 'polite' : undefined}
              aria-atomic="true"
              className="break-words py-3 sm:grid sm:grid-cols-[5rem_1fr] sm:gap-x-3"
            >
              <span className={statusColor[check.status]}>{check.status}</span>{' '}
              <span className="min-w-0">{formatCheckMessage(check.name, check)}</span>
            </li>
          ))}
        </ul>
      )}
      {showPasswordCheck && (
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <button
            type="button"
            disabled={checkingPassword}
            onClick={() => void checkPassword()}
            className="rounded-lg bg-primary px-3 py-2 font-semibold text-white disabled:opacity-60"
          >
            {checkingPassword ? 'Checking 1Password…' : 'Check 1Password'}
          </button>
          <span className="text-text-secondary">
            1Password may ask for approval. The CLI lists item titles in each vault your logins use
            and reads each login item in full. The check compares field names and discards field
            values without printing or logging them.
          </span>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-4">
          {error} Reload this page to try again.
        </p>
      )}
      <h2 className="mt-7 text-lg font-semibold">Next steps</h2>
      <ol className="mt-2 list-decimal space-y-2 pl-5 text-sm">
        <li>
          <strong>Map accounts.</strong> Add each bank or card account and its YNAB account ID to{' '}
          <code>config/accounts.json</code>.
        </li>
        <li>
          <strong>Choose logins.</strong> Use <code>itemName</code> in{' '}
          <code>config/accounts.json</code> to choose a 1Password item for each mapping. Put custom
          vaults and fields under <code>logins</code>, then reload the dashboard.
        </li>
      </ol>
    </div>
  );
}

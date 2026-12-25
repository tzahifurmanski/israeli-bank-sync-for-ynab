'use client';

import { useEffect, useState } from 'react';
import { errorReference } from '@/components/error-screen';
import { reportBrowserError } from '@/lib/browser-errors';

/**
 * The reference an error screen shows. An error from the server has Next's digest, and the server
 * logged it. An error in the page has none, so it is reported here, and its reference is shown
 * once the server has it: a reference is never shown for something the log does not hold.
 */
export function useErrorReference(error: unknown): string | null {
  const digest = errorReference(error);
  const [reported, setReported] = useState<string | null>(null);
  useEffect(() => {
    if (digest !== null) return;
    let live = true;
    void reportBrowserError('render', error).then((reference) => {
      if (live) setReported(reference);
    });
    return () => {
      live = false;
    };
  }, [digest, error]);
  return digest ?? reported;
}

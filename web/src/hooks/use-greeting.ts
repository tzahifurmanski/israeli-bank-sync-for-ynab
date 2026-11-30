'use client';

import { useSyncExternalStore } from 'react';
import { NEUTRAL_GREETING, greetingForDate } from '@/lib/greeting';

/** Re-read the clock once a minute, so a dashboard left open across 12:00 or 18:00 follows it. */
const CLOCK_CHECK_MS = 60_000;

function subscribe(onChange: () => void): () => void {
  const timer = setInterval(onChange, CLOCK_CHECK_MS);
  return () => clearInterval(timer);
}

/**
 * The greeting for the browser's local time. The server render and the hydration pass use the
 * neutral text (`getServerSnapshot`), then the client switches to the real greeting without a
 * hydration mismatch. The snapshot is a string, so React re-renders only when it changes.
 */
export function useGreeting(): string {
  return useSyncExternalStore(
    subscribe,
    () => greetingForDate(new Date()),
    () => NEUTRAL_GREETING
  );
}

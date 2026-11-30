'use client';

import { useEffect, useState } from 'react';

/**
 * The wall clock (`Date.now()`), re-read every `intervalMs` so a live timer re-renders. `null`
 * stops it: no timer runs and the value holds still. Turning it back on reads the clock at once,
 * so a timer that resumes never starts from a stale time.
 */
export function useNow(intervalMs: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (intervalMs === null) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

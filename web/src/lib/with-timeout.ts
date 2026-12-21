/**
 * Run one request under a deadline. At the deadline the request's `AbortSignal` fires (a real
 * `fetch` is cut off) AND the result rejects, so a fetcher that ignores the signal still cannot
 * hang the caller. The timer is always cleared.
 *
 * The one copy: the sync screen's runner (`sync-runner.ts`) and YNAB's notice gate
 * (`ynab-acknowledgement-gate.tsx`) both bound their requests with it.
 */
export async function withTimeout<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`request timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

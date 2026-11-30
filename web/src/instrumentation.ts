/**
 * Next.js instrumentation hook — runs once, before any request handler, in the
 * same Node process that will serve requests. It hands over to `bootServer()`
 * (`web/src/lib/server-boot.ts`): the log file is configured, the app's ONE
 * `op read` for the 1Password credentials note happens (so the biometric prompt
 * surfaces in the terminal running the server, and every route afterward can
 * assume the bundle is either loaded or in a known error state — see
 * `web/src/lib/credentials.ts` + `credentials-gate.tsx`), and the session
 * retention prune is started in the background when retention is switched on.
 *
 * `next dev` also compiles this file for the edge runtime (see `next.config.ts`).
 * The `NEXT_RUNTIME` guard keeps the boot out of any non-Node runtime: it
 * transitively imports `node:child_process` and `node:fs`, which don't exist
 * there (the edge compile resolves `./lib/server-boot` to
 * `server-boot.edge-stub.ts`).
 *
 * Requires no flag (the hook is stable since Next.js 15) and this file living at
 * `web/src/instrumentation.ts` since the app uses a `src/` dir.
 */
import type { Instrumentation } from 'next';

export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  const { bootServer } = await import('./lib/server-boot');
  await bootServer();
}

/**
 * Next calls this for every request that failed on the server: a page that failed to render, a
 * route handler that threw, the proxy. It writes one redacted line through
 * `logServer`, carrying the `digest` the error screen shows as its reference, so a failure the
 * owner saw on screen can be found in `data/logs/ynab-sync.log`. Same runtime guard as
 * `register`. An error thrown in the browser never reaches it.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  const { logRequestError } = await import('./lib/server-boot');
  logRequestError(error, request, context);
};

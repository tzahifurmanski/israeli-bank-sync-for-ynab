/**
 * Edge-runtime stand-in for `./server-boot.ts` — aliased in ONLY for the edge webpack compiler
 * (see `next.config.ts`'s `nextRuntime === 'edge'` branch).
 *
 * `src/middleware.ts` runs in the edge runtime, so Next compiles `instrumentation.ts` for the
 * edge as well as for nodejs, in `next dev` and in `next build` alike. `register()` returns
 * before it dynamically imports `./lib/server-boot` when `NEXT_RUNTIME !== 'nodejs'`, but
 * webpack's static `import()` analysis still needs something resolvable there for the edge
 * compiler, and the real module reaches `node:child_process` (the credentials store) and
 * `node:fs` (the log file and the session store), which the edge runtime cannot bundle.
 *
 * Never invoked (the guard sees to that): each export throws if it somehow were, so a bypassed
 * guard fails loudly instead of booting half a server.
 */
function unreachable(name: string): never {
  throw new Error(`${name}() is not available in the edge runtime`);
}

export function bootServer(): never {
  return unreachable('bootServer');
}

export function configureServerLogFile(): never {
  return unreachable('configureServerLogFile');
}

export function logRequestError(): never {
  return unreachable('logRequestError');
}

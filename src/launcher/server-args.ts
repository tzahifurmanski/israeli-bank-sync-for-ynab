/**
 * How the launcher starts the web server.
 *
 * `next start` listens on every network interface unless it is told otherwise, which would put
 * an app that holds bank credentials in memory, and can write to the budget, on the local
 * network. The server is bound to the loopback interface so nothing off this machine can
 * connect to it at all.
 *
 * An address, not the name `localhost`: a name can resolve to something else, and a server
 * bound to a name listens on only the first address it resolves to. Browsers and Node both
 * reach `http://localhost:<port>` on a server bound to 127.0.0.1.
 */
export const LOOPBACK_HOST = '127.0.0.1';

/** The arguments for `next start`: the port, and the loopback interface only. */
export function nextStartArgs(port: number): string[] {
  return ['start', '-p', String(port), '-H', LOOPBACK_HOST];
}

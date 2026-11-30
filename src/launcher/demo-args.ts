/**
 * Pure CLI arg parsing for `scripts/demo.ts` (`npm run demo`, DECISIONS #129), unit-tested
 * without going through `process.argv`.
 */

/** The demo's default port: next to the app's, never the app's own. */
export const DEFAULT_DEMO_PORT = 3151;

/** The app's port (`npm run app`). The demo never takes it: the owner's real app may be there. */
export const APP_PORT = 3141;

export interface DemoArgs {
  /** An explicit port; `undefined` = `DEFAULT_DEMO_PORT`, or a free one if that is taken. */
  port: number | undefined;
  /** Open the browser once the demo answers (`--no-open` turns it off). */
  open: boolean;
  /** Keep the temporary project root at exit and print its path (`--keep`). */
  keep: boolean;
  /** Rebuild the web app first (`--build`). Without it, an existing build is always used. */
  build: boolean;
  /** Create the temporary root inside this directory instead of the OS temp directory. */
  rootParent: string | undefined;
}

export type DemoArgResult =
  { kind: 'run'; args: DemoArgs } | { kind: 'help' } | { kind: 'error'; message: string };

export const DEMO_USAGE = `Usage: npm run demo -- [--port <n>] [--no-open] [--keep] [--build] [--root-parent <dir>]

Runs the real app on invented data: no bank, no YNAB account, no 1Password. While it runs,
its launcher, server and worker refuse any connection off this machine (a backstop, not a
sandbox; a first run's one-time build runs without it).
Starts a stand-in YNAB and the web server on this machine only, in a temporary project
root it creates, and opens the browser. Ctrl-C stops everything and removes that root.

  --port <n>           Port for the web server (default ${DEFAULT_DEMO_PORT}, or a free one if
                       that is taken). Never ${APP_PORT}, the app's own port.
  --no-open            Do not open the browser; just print the address.
  --keep               Keep the temporary project root when the demo stops, and print its path.
  --build              Rebuild the web app first. Without it the demo uses the existing build,
                       and only builds when there is none.
  --root-parent <dir>  Create the temporary root inside <dir> (it must be under the OS temp
                       directory). For tests and agents.
  --help               Show this help text and exit.
`;

function parsePort(value: string | undefined): number | string {
  if (value === undefined || !/^\d+$/.test(value)) return '--port needs a number';
  const port = Number(value);
  if (port < 1024 || port > 65535) return '--port must be between 1024 and 65535';
  if (port === APP_PORT) {
    return `--port ${APP_PORT} is the app's own port; the demo never uses it (your real app may be running there)`;
  }
  return port;
}

export function parseDemoArgs(argv: readonly string[]): DemoArgResult {
  const args: DemoArgs = {
    port: undefined,
    open: true,
    keep: false,
    build: false,
    rootParent: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { kind: 'help' };
    if (arg === '--no-open') args.open = false;
    else if (arg === '--keep') args.keep = true;
    else if (arg === '--build') args.build = true;
    else if (arg === '--port' || arg?.startsWith('--port=')) {
      const value = arg === '--port' ? argv[++i] : arg.slice('--port='.length);
      const port = parsePort(value);
      if (typeof port === 'string') return { kind: 'error', message: port };
      args.port = port;
    } else if (arg === '--root-parent') {
      const value = argv[++i];
      if (value === undefined || value === '') {
        return { kind: 'error', message: '--root-parent needs a directory' };
      }
      args.rootParent = value;
    } else {
      return { kind: 'error', message: `Unknown flag: ${String(arg)}` };
    }
  }
  return { kind: 'run', args };
}

/**
 * The macOS login service (`npm run service`, DECISIONS #180), the pure part: the launchd agent
 * file, the command it ends up running, and the arguments of the `service` command.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LOG_DIR_RELATIVE } from '../sync/log-path.js';
import { nextStartArgs } from './server-args.js';

export const SERVICE_LABEL = 'local.israeli-bank-sync-for-ynab';

/** The app's port, as `npm run app` uses it. */
export const SERVICE_PORT = 3141;

/** The one file written outside the checkout. */
export const agentFilePath = (homeDir: string): string =>
  path.join(homeDir, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);

/** What `install` keeps in the checkout for the agent: links to `node` and `op`. */
export const serviceDir = (rootDir: string): string => path.join(rootDir, 'data', 'service');
export const serviceBinDir = (rootDir: string): string => path.join(serviceDir(rootDir), 'bin');

/**
 * The agent's stdout and stderr, in the app's log folder. Not `events.jsonl`: that file holds
 * JSON records and has one writer (DECISIONS #125, #170).
 */
export const serviceLogPath = (rootDir: string): string =>
  path.join(rootDir, ...LOG_DIR_RELATIVE.split('/'), 'service.log');

const ENTITIES: ReadonlyArray<readonly [string, string]> = [
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
];

const escapeXml = (text: string): string =>
  ENTITIES.reduce((out, [plain, entity]) => out.replaceAll(plain, entity), text);

const unescapeXml = (text: string): string =>
  [...ENTITIES].reverse().reduce((out, [plain, entity]) => out.replaceAll(entity, plain), text);

/**
 * The agent file for the checkout at `rootDir`. It runs `scripts/service-start.ts` as
 * `node --import <tsx's loader>`, one process that launchd signals directly (DECISIONS #83).
 * `KeepAlive` restarts it only after a failure, so a start that leaves the port to an app already
 * running (exit 0) is not repeated. `Umask` 63 is 077: the output file is the owner's alone.
 */
export function agentPlist(rootDir: string): string {
  const string = (value: string): string => `<string>${escapeXml(value)}</string>`;
  const loader = path.join(rootDir, 'node_modules', 'tsx', 'dist', 'loader.mjs');
  const programArguments = [
    path.join(serviceBinDir(rootDir), 'node'),
    '--import',
    pathToFileURL(loader).href,
    path.join(rootDir, 'scripts', 'service-start.ts'),
  ];
  const log = string(serviceLogPath(rootDir));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(SERVICE_LABEL)}
  <key>ProgramArguments</key>
  <array>
${programArguments.map((argument) => `    ${string(argument)}`).join('\n')}
  </array>
  <key>WorkingDirectory</key>
  ${string(rootDir)}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  ${log}
  <key>StandardErrorPath</key>
  ${log}
</dict>
</plist>
`;
}

/** The checkout an agent file was written for, or null when it does not say. */
export function plistWorkingDirectory(plist: string): string | null {
  const match = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(plist);
  return match?.[1] === undefined ? null : unescapeXml(match[1]);
}

/** The server the service starts: `next start`, on the loopback interface only, run by node. */
export function serviceServerCommand(
  rootDir: string,
  nodePath: string
): { command: string; args: string[]; cwd: string } {
  return {
    command: nodePath,
    args: [path.join(rootDir, 'node_modules', '.bin', 'next'), ...nextStartArgs(SERVICE_PORT)],
    cwd: path.join(rootDir, 'web'),
  };
}

export type ServiceAction = 'install' | 'uninstall' | 'status';

export type ServiceArgResult =
  { kind: 'run'; action: ServiceAction } | { kind: 'help' } | { kind: 'error'; message: string };

export const SERVICE_USAGE = `Usage: npm run service -- <install | uninstall | status>

Starts the app when you log in to macOS and keeps it running, on port ${SERVICE_PORT} (this machine only).

  install     Show the launchd agent file, ask, and write it. The app starts at your next login.
  uninstall   Stop the service and remove every file install made.
  status      Say whether it is installed, loaded and answering.
`;

export function parseServiceArgs(argv: readonly string[]): ServiceArgResult {
  const [first, ...rest] = argv;
  if (first === '--help' || first === '-h') return { kind: 'help' };
  if (rest.length === 0 && (first === 'install' || first === 'uninstall' || first === 'status')) {
    return { kind: 'run', action: first };
  }
  return {
    kind: 'error',
    message: `Expected install, uninstall or status, got: ${argv.join(' ')}`,
  };
}

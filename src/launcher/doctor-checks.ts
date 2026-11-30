/**
 * The facts-in, verdict-out half of `npm run doctor`'s checks (DECISIONS #149): Node, the install,
 * each config file, the OneZero certificate, the port and the web build. Each takes what was
 * read and returns ok, warning or problem with the fix. The reading is the launcher's own
 * (`./install-state.ts`, `./probe.ts`, `./update-notice.ts`, `./decide.ts`) and the app's own
 * (`../sync/config-files.ts`, `../sync/onezero-client-pem.ts`), so the doctor judges a thing the
 * way the code that later meets it does. `./doctor-deps.ts` does the reading.
 *
 * No message repeats a value from a config file or the certificate file: the config lines come
 * from `config-files.ts`'s words, and the certificate lines from the loader's `problem`.
 */
import type { ConfigFileKind, ConfigFileReport } from '../sync/config-files.js';
import {
  isOneZeroClientCertError,
  oneZeroClientPemModeSentence,
} from '../sync/onezero-client-pem.js';
import { shouldRebuild } from './decide.js';
import type { CheckResult } from './doctor.js';
import type { InstallState } from './install-state.js';
import { nodeIsBelow } from './install-state.js';
import { cleanTerminalText, type PortState } from './probe.js';
import {
  describeRunningApp,
  installCommand,
  restartCommand,
  type RunningAppVerdict,
} from './update-notice.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

// ---------------------------------------------------------------------------
// Node
// ---------------------------------------------------------------------------

/** Node against `engines.node` (the launcher's rule, which only warns: here it is a problem). */
export function checkNode({
  version,
  engines,
  nvmrc,
}: {
  version: string;
  engines: string | null;
  nvmrc: string | null;
}): CheckResult {
  const shown = version.replace(/^v/, '');
  if (engines === null) {
    return {
      status: 'warning',
      detail: `Node ${shown}; package.json names no engines.node, so the version was not checked.`,
    };
  }
  if (!nodeIsBelow(version, engines)) {
    return { status: 'ok', detail: `Node ${shown}, and package.json engines asks for ${engines}.` };
  }
  const tested = nvmrc === null ? '' : ` (CI tests Node ${nvmrc}, from .nvmrc)`;
  return {
    status: 'problem',
    detail: `Node ${shown} is older than this project needs (package.json engines: ${engines}).`,
    fix: `install a Node version that ${engines} allows${tested}, then run npm install again`,
  };
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/**
 * `node_modules` against `package-lock.json`, and each patch's added lines against its files: the
 * check `npm run app` makes before it builds (`readInstallState`). The patch half reads the same
 * marker the patch tests use, a line the patch adds being in the installed file, for every line.
 * The fix is the launcher's: `npm install`, or, for a patch, removing the package folder first.
 */
export function checkDependencies({
  installed,
  install,
}: {
  /** Whether npm's record of an install (`node_modules/.package-lock.json`) is there. */
  installed: boolean;
  install: InstallState;
}): CheckResult {
  if (!installed) {
    return {
      status: 'problem',
      detail: 'the dependencies are not installed (no node_modules/.package-lock.json).',
      fix: 'run npm install',
    };
  }
  const facts: string[] = [];
  if (install.lockfile.kind === 'mismatch') {
    const { count } = install.lockfile;
    const differ = count === 1 ? '1 package differs' : `${count} packages differ`;
    facts.push(
      `node_modules does not match package-lock.json (${differ}, first ${cleanTerminalText(install.lockfile.first)}).`
    );
  }
  for (const patch of install.unpatched) {
    facts.push(
      `${cleanTerminalText(patch.packageDir)} is missing changes from ${cleanTerminalText(patch.patchFile)} ` +
        '(the patch changed after the package was installed).'
    );
  }
  const step = installCommand(install);
  if (step !== null) return { status: 'problem', detail: facts.join(' '), fix: `run ${step}` };
  if (install.lockfile.kind === 'unknown') {
    return {
      status: 'warning',
      detail:
        'every patch in patches/ is applied, but node_modules could not be compared with package-lock.json.',
      fix: 'if a command fails, run npm install',
    };
  }
  return {
    status: 'ok',
    detail: 'node_modules matches package-lock.json, and every patch in patches/ is applied.',
  };
}

// ---------------------------------------------------------------------------
// Config files
// ---------------------------------------------------------------------------

/** How many mappings `config/accounts.json` has, and whether one is a OneZero account. */
export function accountsSummary(doc: unknown): { mapped: number; mapsOneZero: boolean } {
  const mappings = isRecord(doc) && Array.isArray(doc.mappings) ? doc.mappings : [];
  return {
    mapped: mappings.length,
    mapsOneZero: mappings.some((m) => isRecord(m) && m.provider === 'oneZero'),
  };
}

/**
 * One live config file as `reportConfigFile` judged it (the one validator, DECISIONS #122):
 * invalid is a problem, an unknown key or a passed-over entry a warning, missing a state. A
 * missing accounts file is a warning (a sync has nothing to fetch); the others are optional.
 */
export function checkConfigFile(
  kind: ConfigFileKind,
  report: ConfigFileReport,
  mappedAccounts?: number
): CheckResult {
  if (report.status === 'invalid') {
    return {
      status: 'problem',
      detail: `${report.reason ?? 'cannot be used'}.`,
      fix: report.advice,
    };
  }
  if (report.status === 'missing') {
    return kind === 'accounts'
      ? { status: 'warning', detail: `not there. ${report.advice ?? ''}`.trim() }
      : { status: 'ok', detail: `not there (optional). ${report.advice ?? ''}`.trim() };
  }
  if (report.warnings !== undefined && report.warnings.length > 0) {
    return {
      status: 'warning',
      detail: `loads, but the app passes over ${report.warnings.join('; ')}.`,
      fix: `correct or remove what is named; config/${kind}.schema.json says what each place allows`,
    };
  }
  if (kind !== 'accounts' || mappedAccounts === undefined)
    return { status: 'ok', detail: 'valid.' };
  if (mappedAccounts === 0) {
    return {
      status: 'warning',
      detail: 'valid, but it maps no accounts, so a sync has nothing to fetch.',
      fix: 'add one mapping per YNAB account; the README section "Find your YNAB account ids" says where the ids are',
    };
  }
  return { status: 'ok', detail: `valid; it maps ${plural(mappedAccounts, 'account')}.` };
}

// ---------------------------------------------------------------------------
// OneZero client certificate
// ---------------------------------------------------------------------------

export interface OneZeroCertDeps {
  /** Whether `config/accounts.json` maps a OneZero account; null when that file cannot be used. */
  mapsOneZero: boolean | null;
  /** The file this process would use (pinned from the project root, as every OneZero caller does). */
  pemPath(): string;
  /** The library's loader: throws its `OneZeroClientCertError` when the file cannot be used. */
  load(): void;
  /** The file's permission bits when others can open it, from its metadata only (never its content). */
  openMode(path: string): number | undefined;
  platform: NodeJS.Platform;
}

const PEM_FIX = (path: string): string =>
  `put the OneZero app's client certificate and its private key, as one PEM file, at ${path}, ` +
  'or set YNAB_SYNC_ONEZERO_CLIENT_PEM to the absolute path of that file ' +
  '(docs/reference/setup-and-integrations.md, "OneZero client certificate")';

/**
 * The OneZero certificate file, only when a OneZero account is mapped: the rules
 * `prepareOneZeroClientCert` applies before a OneZero sign-in (the loader's checks, and a warning
 * when the file's mode lets other users open it). The mode comes from `stat`, never the content.
 */
export function checkOneZeroCert(deps: OneZeroCertDeps): CheckResult {
  if (deps.mapsOneZero === null) {
    return {
      status: 'warning',
      detail: 'not checked, because config/accounts.json cannot be used (its line says why).',
      skipped: 'config/accounts.json cannot be used',
    };
  }
  if (!deps.mapsOneZero) {
    return { status: 'ok', detail: 'not needed: config/accounts.json maps no OneZero account.' };
  }
  const path = deps.pemPath();
  const mode = deps.platform === 'win32' ? undefined : deps.openMode(path);
  const modeSentence = mode === undefined ? '' : ` ${oneZeroClientPemModeSentence(path, mode)}`;
  try {
    deps.load();
  } catch (error) {
    if (isOneZeroClientCertError(error)) {
      return {
        status: 'problem',
        detail: `${error.problem} (${path}).${modeSentence}`,
        fix: PEM_FIX(path),
      };
    }
    const type = error instanceof Error ? error.name : 'a thrown value';
    return { status: 'problem', detail: `${path} could not be checked (${type}).${modeSentence}` };
  }
  if (mode !== undefined) return { status: 'warning', detail: modeSentence.trim() };
  return {
    status: 'ok',
    detail:
      deps.platform === 'win32'
        ? `${path} holds a certificate and its matching private key (its permissions are not checked on Windows).`
        : `${path} holds a certificate and its matching private key, and only you can open it.`,
  };
}

// ---------------------------------------------------------------------------
// Port
// ---------------------------------------------------------------------------

/** The app's port, as the launcher's probe classifies it (`classifyPort`). */
export function checkPort(state: PortState, port: number, timeoutMs: number): CheckResult {
  switch (state.kind) {
    case 'free':
      return { status: 'ok', detail: 'free; npm run app starts the app on it.' };
    case 'this-app':
      return {
        status: 'ok',
        detail: `this app is already running on it (credentials: ${state.status}).`,
      };
    case 'foreign':
      return {
        status: 'problem',
        detail: 'something else is listening on it, not this app, so npm run app cannot start.',
        fix: `find it with lsof -ti :${port} and stop it (never a process you did not start yourself)`,
      };
    case 'slow':
      return {
        status: 'warning',
        detail:
          `something accepted the connection but did not answer within ${timeoutMs / 1000} s: ` +
          'probably this app still starting (waiting for the 1Password prompt in its terminal), or hung.',
        fix: `wait for it, or find it with lsof -ti :${port}`,
      };
    case 'unknown':
      return {
        status: 'warning',
        detail: `could not be probed (${cleanTerminalText(state.detail)}); npm run app will say more if it cannot start.`,
      };
  }
}

// ---------------------------------------------------------------------------
// Web build
// ---------------------------------------------------------------------------

export interface BuildFacts {
  /** The app answering on the port, judged against the checkout (`judgeRunningApp`); else null. */
  running: { url: string; verdict: RunningAppVerdict } | null;
  install: InstallState;
  /** `web/.next/BUILD_ID`'s time, or null without a build. */
  buildIdMtimeMs: number | null;
  /** The newest time among the watched sources (`WATCHED_PATHS`). */
  newestSourceMtimeMs: number;
}

/**
 * Whether the build is behind the checkout. With the app running, the launcher's out-of-date
 * notice (its build stamp against the checkout, DECISIONS #140); without, the launcher's rebuild
 * rule (`shouldRebuild`). Behind is a warning: `npm run app` builds when it is.
 */
export function checkBuild(facts: BuildFacts): CheckResult {
  if (facts.running !== null) {
    const { url, verdict } = facts.running;
    if (verdict.kind === 'current') {
      return { status: 'ok', detail: `the app running at ${url} was built from this checkout.` };
    }
    if (verdict.kind === 'dev') {
      return {
        status: 'ok',
        detail: `the app at ${url} is a development server, which builds as it goes.`,
      };
    }
    const [why = ''] = describeRunningApp({ url, verdict, install: facts.install, tag: '' });
    return {
      status: 'warning',
      detail: why.trim(),
      fix: `stop that app (Ctrl-C in its terminal), then run ${restartCommand(facts.install)}`,
    };
  }
  const decision = shouldRebuild({
    buildIdMtimeMs: facts.buildIdMtimeMs,
    newestSourceMtimeMs: facts.newestSourceMtimeMs,
    forceBuild: false,
  });
  if (!decision.rebuild) {
    return { status: 'ok', detail: 'web/.next is newer than every file it is built from.' };
  }
  return facts.buildIdMtimeMs === null
    ? {
        status: 'warning',
        detail: 'there is no web build yet.',
        fix: 'npm run app builds it when it first starts',
      }
    : {
        status: 'warning',
        detail: "the web build is older than this checkout's sources.",
        fix: 'npm run app rebuilds it before it starts',
      };
}

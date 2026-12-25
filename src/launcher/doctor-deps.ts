/**
 * The real `npm run doctor` (DECISIONS #149): every effect the checks need, read from this
 * checkout (`nodeDoctorDeps`), and the list of checks over them (`doctorChecks`). Each effect is
 * one the app or the launcher already has: the launcher's port probe and install check, the
 * app's config reader, the OneZero loader and mode check, Puppeteer's own launcher, and the one
 * `op` runner. A test replaces the probe, the Chrome launch and the `op` runner, and never
 * reaches port 3141, a real Chrome or 1Password.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultExec, type OpExec } from '../credentials/op-exec.js';
import { planConfiguredCredentials } from '../credentials/credential-load.js';
import type { CredentialPlan } from '../credentials/credential-plan.js';
import { resolveAppLocation } from '../credentials/op-location.js';
import {
  CONFIG_FILE_KINDS,
  configFileName,
  readConfigFile,
  reportConfigFile,
  type ConfigFileKind,
  type ConfigFileRead,
} from '../sync/config-files.js';
import { isDemoMode } from '../sync/demo-mode.js';
import {
  loadOneZeroClientCertForApp,
  oneZeroClientPemOpenMode,
  pinOneZeroClientPemPath,
} from '../sync/onezero-client-pem.js';
import { watchedSourceRoots } from './build-freshness.js';
import type { CheckResult, DoctorCheck } from './doctor.js';
import {
  accountsSummary,
  checkBuild,
  checkConfigFile,
  checkDependencies,
  checkNode,
  checkOneZeroCert,
  checkPort,
} from './doctor-checks.js';
import { checkChrome, launchPinnedChrome } from './doctor-chrome.js';
import { onePasswordCheck } from './doctor-op.js';
import { buildIdMtimeMs, newestMtimeMs } from './fs-scan.js';
import { readInstallState, readNodeRequirement, type InstallState } from './install-state.js';
import { classifyPort, type ProbeOutcome } from './probe.js';
import {
  ALREADY_RUNNING_PROBE_MS,
  appUrl,
  probeStatus,
  readCheckout,
  readRunningBuild,
} from './running-app.js';
import { judgeRunningApp, type CheckoutFacts } from './update-notice.js';

/** The app's port: the one `npm run app` serves on. */
export const DOCTOR_PORT = 3141;

/** Everything the checks read or run. */
export interface DoctorDeps {
  rootDir: string;
  nodeVersion: string;
  platform: NodeJS.Platform;
  /** Demo mode is on (`isDemoMode()`, the one reader of the switch). */
  demo: boolean;
  port: number;
  probe(): Promise<ProbeOutcome>;
  exec: OpExec;
  /** Where the app reads each login from (`config/accounts.json`); runs no `op`. */
  credentialPlan(): Promise<CredentialPlan>;
  /** The app's own vault, `YNAB_SYNC_OP_VAULT`. */
  appVault(): string;
  launchChrome(): Promise<void>;
  readConfig(kind: ConfigFileKind): Promise<ConfigFileRead>;
  oneZeroPemPath(): string;
  loadOneZeroPem(): void;
  pemOpenMode(path: string): number | undefined;
  checkout(): CheckoutFacts;
  buildIdMtimeMs(): number | null;
  newestSourceMtimeMs(): number;
  readInstall(): InstallState;
  /** Whether npm's record of an install, `node_modules/.package-lock.json`, is there. */
  installed(): boolean;
  nodeRequirement(): { engines: string | null; nvmrc: string | null };
}

/** The real effects for the checkout at `rootDir`. The web app can have a separate data root. */
export function nodeDoctorDeps(
  rootDir: string,
  options: { port?: number; dataRoot?: string } = {}
): DoctorDeps {
  const dataRoot = options.dataRoot ?? rootDir;
  const port = options.port ?? DOCTOR_PORT;
  return {
    rootDir,
    nodeVersion: process.version,
    platform: process.platform,
    demo: isDemoMode(),
    port,
    probe: () => probeStatus(port, ALREADY_RUNNING_PROBE_MS),
    exec: defaultExec,
    credentialPlan: () => planConfiguredCredentials(join(dataRoot, 'config')),
    appVault: () => resolveAppLocation().vault,
    launchChrome: () => launchPinnedChrome(rootDir),
    readConfig: (kind) => readConfigFile(join(dataRoot, 'config'), kind),
    // Pinned from this root, as every process that talks to OneZero pins it (DECISIONS #119).
    oneZeroPemPath: () => pinOneZeroClientPemPath(dataRoot),
    loadOneZeroPem: (): void => {
      pinOneZeroClientPemPath(dataRoot);
      loadOneZeroClientCertForApp();
    },
    pemOpenMode: (path) => oneZeroClientPemOpenMode(path),
    checkout: () => readCheckout(rootDir),
    buildIdMtimeMs: () => buildIdMtimeMs(join(rootDir, 'web')),
    newestSourceMtimeMs: () => Math.max(0, ...watchedSourceRoots(rootDir).map(newestMtimeMs)),
    readInstall: () => readInstallState(rootDir),
    installed: () => existsSync(join(rootDir, 'node_modules', '.package-lock.json')),
    nodeRequirement: () => readNodeRequirement(rootDir),
  };
}

function once<T>(read: () => T): () => T {
  let cached: { value: T } | undefined;
  return () => (cached ??= { value: read() }).value;
}

/**
 * The checks, in the order they print: the quick local ones first, and the 1Password one last,
 * because it may ask for approval. The port is probed once, for the port and build checks, and
 * `config/accounts.json` read once, for its own check and the OneZero one.
 */
export function doctorChecks(deps: DoctorDeps, options: { skipOp: boolean }): DoctorCheck[] {
  const accounts = once(() => deps.readConfig('accounts'));
  const probe = once(() => deps.probe());
  const install = once(() => deps.readInstall());

  const configChecks = CONFIG_FILE_KINDS.map((kind): DoctorCheck => ({
    name: configFileName(kind),
    run: async (): Promise<CheckResult> => {
      const read =
        kind === 'accounts' ? accounts : (): Promise<ConfigFileRead> => deps.readConfig(kind);
      const report = await reportConfigFile(kind, read);
      if (kind !== 'accounts' || report.status !== 'ok') return checkConfigFile(kind, report);
      const loaded = await accounts();
      const doc = loaded.status === 'ok' ? loaded.doc : null;
      return checkConfigFile(kind, report, accountsSummary(doc).mapped);
    },
  }));

  return [
    {
      name: 'Node.js',
      run: () => checkNode({ version: deps.nodeVersion, ...deps.nodeRequirement() }),
    },
    {
      name: 'Dependencies',
      run: () => checkDependencies({ installed: deps.installed(), install: install() }),
    },
    { name: 'Chrome', run: () => checkChrome(() => deps.launchChrome()) },
    ...configChecks,
    {
      name: 'OneZero certificate',
      run: async (): Promise<CheckResult> => {
        let mapsOneZero: boolean | null;
        try {
          const loaded = await accounts();
          mapsOneZero = loaded.status === 'ok' && accountsSummary(loaded.doc).mapsOneZero;
        } catch {
          mapsOneZero = null; // silent-ok: the accounts line names why
        }
        return checkOneZeroCert({
          mapsOneZero,
          pemPath: () => deps.oneZeroPemPath(),
          load: () => deps.loadOneZeroPem(),
          openMode: (path) => deps.pemOpenMode(path),
          platform: deps.platform,
        });
      },
    },
    {
      name: `Port ${deps.port}`,
      run: async () => checkPort(classifyPort(await probe()), deps.port, ALREADY_RUNNING_PROBE_MS),
    },
    {
      name: 'Web build',
      run: async (): Promise<CheckResult> => {
        const outcome = await probe();
        if (outcome.reachable && classifyPort(outcome).kind === 'this-app') {
          const verdict = judgeRunningApp(readRunningBuild(outcome.body), deps.checkout());
          return checkBuild({
            running: { url: appUrl(deps.port), verdict },
            install: install(),
            buildIdMtimeMs: null,
            newestSourceMtimeMs: 0,
          });
        }
        return checkBuild({
          running: null,
          install: install(),
          buildIdMtimeMs: deps.buildIdMtimeMs(),
          newestSourceMtimeMs: deps.newestSourceMtimeMs(),
        });
      },
    },
    doctorOnePasswordCheck(deps, options.skipOp),
  ];
}

/** A separate request can run just this check without launching Chrome again. */
export function doctorOnePasswordCheck(deps: DoctorDeps, skipOp: boolean): DoctorCheck {
  return onePasswordCheck({
    skip: skipOp,
    demo: deps.demo,
    exec: deps.exec,
    plan: () => deps.credentialPlan(),
    appVault: deps.appVault(),
  });
}

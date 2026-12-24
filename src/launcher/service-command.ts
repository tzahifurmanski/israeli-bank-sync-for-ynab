/**
 * What `npm run service -- install | uninstall | status` does (DECISIONS #180). The only file it
 * writes outside the checkout is the launchd agent, after showing it and asking. `launchctl`, the
 * question, the output and the port probe are injected (`scripts/service.ts`).
 */
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { LOG_DIR_RELATIVE } from '../sync/log-path.js';
import {
  agentFilePath,
  agentPlist,
  plistWorkingDirectory,
  SERVICE_LABEL,
  SERVICE_PORT,
  serviceBinDir,
  serviceDir,
  serviceLogPath,
  type ServiceAction,
} from './service.js';

const TAG = '[service]';

export interface ServiceDeps {
  rootDir: string;
  homeDir: string;
  platform: NodeJS.Platform;
  uid: number;
  env: Readonly<Record<string, string | undefined>>;
  out(line: string): void;
  /** True only when the person said yes. */
  confirm(question: string): Promise<boolean>;
  /** Runs `launchctl` and returns its exit code. */
  launchctl(args: string[]): number;
  /** Whether this app answers on the port. */
  appAnswers(port: number): Promise<boolean>;
}

/** The installed agent file, or null when there is none. */
function readAgent(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The other checkout an installed agent belongs to, while that checkout is still there. */
function otherCheckout(installed: string | null, rootDir: string): string | null {
  const owner = installed === null ? null : plistWorkingDirectory(installed);
  return owner !== null && owner !== rootDir && existsSync(owner) ? owner : null;
}

function refuseOtherCheckout(deps: ServiceDeps, other: string): number {
  deps.out(
    `${TAG} the installed service belongs to another checkout: ${other}. ` +
      'Run `npm run service -- uninstall` there first. Nothing was changed.'
  );
  return 1;
}

/**
 * The first executable `name` on PATH, not resolved through its links, so an upgrade that moves
 * the real file keeps working. npm puts `node_modules` folders first on a script's PATH; those
 * and anything in the checkout are passed over.
 */
function findOnPath(name: string, deps: ServiceDeps): string | null {
  for (const dir of (deps.env.PATH ?? '').split(path.delimiter)) {
    const inCheckout = dir === deps.rootDir || dir.startsWith(`${deps.rootDir}${path.sep}`);
    if (!path.isAbsolute(dir) || inCheckout || dir.split(path.sep).includes('node_modules')) {
      continue;
    }
    const file = path.join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // silent-ok: not in this folder; finding it in none is said by the caller.
    }
  }
  return null;
}

const serviceTarget = (uid: number): string => `gui/${uid}/${SERVICE_LABEL}`;

const isLoaded = (deps: ServiceDeps): boolean =>
  deps.launchctl(['print', serviceTarget(deps.uid)]) === 0;

async function install(deps: ServiceDeps): Promise<number> {
  const file = agentFilePath(deps.homeDir);
  const installed = readAgent(file);
  const other = otherCheckout(installed, deps.rootDir);
  if (other !== null) return refuseOtherCheckout(deps, other);

  const node = findOnPath('node', deps);
  if (node === null) {
    deps.out(`${TAG} node was not found on your PATH. Nothing was written.`);
    return 1;
  }
  const op = findOnPath('op', deps);
  const plist = agentPlist(deps.rootDir);
  const bin = serviceBinDir(deps.rootDir);

  deps.out(`${TAG} this file will be ${installed === null ? 'written' : 'replaced'}: ${file}\n`);
  deps.out(plist);
  deps.out(`${TAG} and, inside the checkout, links in ${bin} to:`);
  deps.out(`  node  ${node}`);
  if (op === null) {
    deps.out(
      `${TAG} op was not found on your PATH, so the service will not reach 1Password. ` +
        'Install the 1Password CLI and run install again.'
    );
  } else {
    deps.out(`  op    ${op}`);
  }
  const unseen = Object.keys(deps.env)
    .filter((name) => /^(YNAB_|ISRAELI_BANKS_)/.test(name))
    .sort();
  if (unseen.length > 0) {
    deps.out(
      `${TAG} the service does not see your shell's variables, so these will not apply to it: ` +
        `${unseen.join(', ')}`
    );
  }
  if (!(await deps.confirm(`Write ${file}?`))) {
    deps.out(`${TAG} nothing was written.`);
    return 1;
  }

  // launchd opens the output file itself, so its folder has to be there.
  mkdirSync(path.join(deps.rootDir, ...LOG_DIR_RELATIVE.split('/')), {
    recursive: true,
    mode: 0o700,
  });
  rmSync(bin, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  symlinkSync(node, path.join(bin, 'node'));
  if (op !== null) symlinkSync(op, path.join(bin, 'op'));

  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  try {
    writeFileSync(temporary, plist, { mode: 0o644 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }

  deps.out(
    `${TAG} installed. The app starts at your next login; to use it now, run \`npm run app\`.`
  );
  return 0;
}

function uninstall(deps: ServiceDeps): number {
  const file = agentFilePath(deps.homeDir);
  const other = otherCheckout(readAgent(file), deps.rootDir);
  if (other !== null) return refuseOtherCheckout(deps, other);

  let code = 0;
  if (isLoaded(deps) && deps.launchctl(['bootout', serviceTarget(deps.uid)]) !== 0) {
    deps.out(
      `${TAG} could not stop the running service; it goes on until you log out. ` +
        `To stop it now: launchctl bootout ${serviceTarget(deps.uid)}`
    );
    code = 1;
  }
  rmSync(file, { force: true });
  rmSync(serviceDir(deps.rootDir), { recursive: true, force: true });
  rmSync(serviceLogPath(deps.rootDir), { force: true });
  deps.out(`${TAG} removed. The app no longer starts at login.`);
  return code;
}

async function status(deps: ServiceDeps): Promise<number> {
  const file = agentFilePath(deps.homeDir);
  const installed = readAgent(file);
  if (installed === null) {
    deps.out(`${TAG} not installed (no ${file}).`);
  } else {
    deps.out(`${TAG} installed: ${file}`);
    if (installed !== agentPlist(deps.rootDir)) {
      deps.out(
        `${TAG} the file differs from what install would write here ` +
          `(it is for ${plistWorkingDirectory(installed) ?? 'an unknown folder'}).`
      );
    }
    deps.out(`${TAG} output: ${serviceLogPath(deps.rootDir)}`);
  }
  deps.out(`${TAG} loaded: ${isLoaded(deps) ? 'yes' : 'no'}`);
  const answers = await deps.appAnswers(SERVICE_PORT);
  deps.out(`${TAG} app answering on port ${SERVICE_PORT}: ${answers ? 'yes' : 'no'}`);
  return 0;
}

/** Runs one action and returns the exit code. */
export async function runService(action: ServiceAction, deps: ServiceDeps): Promise<number> {
  if (deps.platform !== 'darwin') {
    deps.out(`${TAG} the login service is for macOS only.`);
    return 1;
  }
  switch (action) {
    case 'install':
      return install(deps);
    case 'uninstall':
      return uninstall(deps);
    case 'status':
      return status(deps);
  }
}

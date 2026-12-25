import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { makeThrowawayClientPem } from '../../mcp-servers/israeli-banks/src/test-support/throwaway-client-pem.js';
import {
  OP_TIMEOUT_MS,
  __setOpProcessRunnerForTests,
  type OpExec,
} from '../credentials/op-exec.js';
import { DEMO_ENV } from '../sync/demo-mode.js';
import { ONE_ZERO_CLIENT_PEM_ENV } from '../sync/onezero-client-pem.js';
import { readConfigJson } from '../sync/test-support/config-files.js';
import { runDoctor, type DoctorCheck } from './doctor.js';
import { DOCTOR_PORT, doctorChecks, nodeDoctorDeps, type DoctorDeps } from './doctor-deps.js';
import type { ProbeOutcome } from './probe.js';

const PAIR = makeThrowawayClientPem();
const TITLES = ['ynab_api_token', 'OneZero', 'Max', 'YNAB-Sync-Credentials-tokens'];
const LISTING = JSON.stringify(TITLES.map((title) => ({ id: title, title })));
const VAULT = 'YNAB-Automation';

// Nothing here may reach port 3141, a real Chrome or the real `op`: the probe is a fake or a
// closed port of the test's own, the Chrome cache is empty for the whole file (Puppeteer reads it
// when first loaded), and `op` is a fake runner or the process-runner seam, which starts nothing.
const savedEnv = {
  cache: process.env['PUPPETEER_CACHE_DIR'],
  executable: process.env['PUPPETEER_EXECUTABLE_PATH'],
  pem: process.env[ONE_ZERO_CLIENT_PEM_ENV],
  demo: process.env[DEMO_ENV],
  vault: process.env['YNAB_SYNC_OP_VAULT'],
  item: process.env['YNAB_SYNC_OP_ITEM'],
  tokenRef: process.env['YNAB_TOKEN_REF'],
};
function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

let scratch = '';
let emptyCache = '';
beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ibs-doctor-deps-'));
  emptyCache = fs.mkdtempSync(path.join(os.tmpdir(), 'ibs-doctor-deps-cache-'));
  process.env['PUPPETEER_CACHE_DIR'] = emptyCache;
  delete process.env['PUPPETEER_EXECUTABLE_PATH'];
  for (const name of [
    ONE_ZERO_CLIENT_PEM_ENV,
    DEMO_ENV,
    'YNAB_SYNC_OP_VAULT',
    'YNAB_SYNC_OP_ITEM',
    'YNAB_TOKEN_REF',
  ]) {
    delete process.env[name];
  }
});
afterEach(() => {
  // A OneZero check pins the PEM path into the environment, as every OneZero caller does.
  delete process.env[ONE_ZERO_CLIENT_PEM_ENV];
  delete process.env[DEMO_ENV];
});
afterAll(() => {
  restore('PUPPETEER_CACHE_DIR', savedEnv.cache);
  restore('PUPPETEER_EXECUTABLE_PATH', savedEnv.executable);
  restore(ONE_ZERO_CLIENT_PEM_ENV, savedEnv.pem);
  restore(DEMO_ENV, savedEnv.demo);
  restore('YNAB_SYNC_OP_VAULT', savedEnv.vault);
  restore('YNAB_SYNC_OP_ITEM', savedEnv.item);
  restore('YNAB_TOKEN_REF', savedEnv.tokenRef);
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.rmSync(emptyCache, { recursive: true, force: true });
});

let rootCount = 0;
/** A fresh project root: `package.json` with engines, and whatever files the test names. */
function makeRoot(files: Record<string, string> = {}): string {
  rootCount += 1;
  const root = path.join(scratch, `root-${rootCount}`);
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ engines: { node: '>=22.0.0' } }),
    '.nvmrc': '26\n',
    ...files,
  };
  for (const [relative, text] of Object.entries(all)) {
    const file = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

const accountsWith = (providers: string[]): string =>
  JSON.stringify({
    mappings: providers.map((provider, i) => ({
      ynabAccountId: `0000000${i}-0000-0000-0000-000000000000`,
      ynabAccountName: `Account ${i}`,
      provider,
    })),
  });

/** A port nothing listens on: bound once by the test, then closed. Never 3141. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  expect(port).not.toBe(3141);
  return port;
}

const notListening = async (): Promise<ProbeOutcome> => ({
  reachable: false,
  failure: 'refused',
  detail: 'ECONNREFUSED',
});

/** A fake `op` that lists every item and returns login fields, recording each call. */
function itemListing(): { exec: OpExec; calls: string[][] } {
  const calls: string[][] = [];
  const fieldsByItem: Record<string, string[]> = {
    OneZero: ['email', 'password'],
    Max: ['username', 'password'],
  };
  return {
    calls,
    exec: (_cmd, args) => {
      calls.push(args);
      if (args[0] === 'item' && args[1] === 'get') {
        const item = args[2] ?? '';
        const fields = (fieldsByItem[item] ?? []).map((name) => ({ id: name, label: name }));
        return JSON.stringify({ id: item, title: item, fields });
      }
      return LISTING;
    },
  };
}

/** The real deps for `root`, with the three outside effects faked. */
function fakedDeps(root: string, overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    ...nodeDoctorDeps(root, { port: 1 }),
    probe: notListening,
    launchChrome: async () => undefined,
    exec: itemListing().exec,
    ...overrides,
  };
}

async function lines(checks: DoctorCheck[]): Promise<{ lines: string[]; exitCode: number }> {
  const out: string[] = [];
  const report = await runDoctor(checks, (line) => out.push(line));
  return { lines: out, exitCode: report.exitCode };
}

/** The result line of check `name` (not the notice printed before it). */
const lineFor = (all: string[], name: string): string =>
  all.find((line) => !line.startsWith('note') && line.includes(`  ${name}: `)) ??
  `(no line for ${name})`;

describe('doctorChecks', () => {
  it('runs every check, in this order, the 1Password one last', () => {
    const checks = doctorChecks(fakedDeps(makeRoot()), { skipOp: false });
    expect(checks.map((c) => c.name)).toEqual([
      'Node.js',
      'Dependencies',
      'Chrome',
      'config/accounts.json',
      'config/provider-rules.json',
      'config/category-rules.json',
      'config/payee-aliases.json',
      'OneZero certificate',
      'Port 1',
      'Web build',
      '1Password',
    ]);
    expect(DOCTOR_PORT).toBe(3141);
    expect(nodeDoctorDeps(makeRoot()).port).toBe(3141);
  });

  it('a set-up checkout: every line ok but the build, which npm run app makes', async () => {
    const installed = { 'node_modules/a': { version: '1.0.0' } };
    const root = makeRoot({
      'config/accounts.json': accountsWith(['oneZero', 'max']),
      'config/onezero-client.pem': PAIR.keyPkcs8 + PAIR.cert,
      'package-lock.json': JSON.stringify({ packages: { '': {}, ...installed } }),
      'node_modules/.package-lock.json': JSON.stringify({ packages: installed }),
    });
    fs.chmodSync(path.join(root, 'config', 'onezero-client.pem'), 0o600);
    const op = itemListing();
    const { lines: out, exitCode } = await lines(
      doctorChecks(fakedDeps(root, { exec: op.exec }), { skipOp: false })
    );
    expect(lineFor(out, 'Node.js')).toMatch(
      /^ok {7}Node\.js: Node \d+\.\d+\.\d+, and package\.json engines asks for >=22\.0\.0\.$/
    );
    expect(lineFor(out, 'Chrome')).toMatch(/^ok /);
    expect(lineFor(out, 'config/accounts.json')).toBe(
      'ok       config/accounts.json: valid; it maps 2 accounts.'
    );
    expect(lineFor(out, 'config/provider-rules.json')).toMatch(
      /^ok {7}config\/provider-rules\.json: not there \(optional\)\./
    );
    expect(lineFor(out, 'OneZero certificate')).toBe(
      `ok       OneZero certificate: ${path.join(root, 'config', 'onezero-client.pem')} holds a ` +
        'certificate and its matching private key, and only you can open it.'
    );
    expect(lineFor(out, 'Port 1')).toBe('ok       Port 1: free; npm run app starts the app on it.');
    expect(lineFor(out, 'Web build')).toBe(
      'warning  Web build: there is no web build yet. Fix: npm run app builds it when it first starts.'
    );
    expect(lineFor(out, '1Password')).toMatch(/^ok {7}1Password: the 1Password CLI is signed in/);
    expect(op.calls).toEqual([
      ['item', 'list', '--vault', VAULT, '--format', 'json'],
      ['item', 'get', 'OneZero', '--vault', VAULT, '--format', 'json'],
      ['item', 'get', 'Max', '--vault', VAULT, '--format', 'json'],
    ]);
    expect(lineFor(out, 'Dependencies')).toBe(
      'ok       Dependencies: node_modules matches package-lock.json, and every patch in patches/ is applied.'
    );
    expect(out.filter((l) => /^(warning|problem)/.test(l))).toHaveLength(1);
    expect(exitCode).toBe(0);
  });

  it('a fresh checkout: no install, no accounts; OneZero not needed', async () => {
    const { lines: out, exitCode } = await lines(
      doctorChecks(fakedDeps(makeRoot()), { skipOp: true })
    );
    expect(lineFor(out, 'Dependencies')).toBe(
      'problem  Dependencies: the dependencies are not installed (no node_modules/.package-lock.json). Fix: run npm install.'
    );
    expect(lineFor(out, 'config/accounts.json')).toMatch(
      /^warning {2}config\/accounts\.json: not there\. No accounts are set up\./
    );
    expect(lineFor(out, 'OneZero certificate')).toBe(
      'ok       OneZero certificate: not needed: config/accounts.json maps no OneZero account.'
    );
    expect(lineFor(out, '1Password')).toMatch(/^warning {2}1Password: not checked \(--no-op\)/);
    expect(out.at(-1)).toContain('Not checked: 1Password (--no-op).');
    expect(exitCode).toBe(1);
  });

  it('an invalid accounts file: a problem, and the OneZero check says it could not look', async () => {
    const root = makeRoot({ 'config/accounts.json': '{ "mappings": [ ' });
    const { lines: out } = await lines(doctorChecks(fakedDeps(root), { skipOp: true }));
    expect(lineFor(out, 'config/accounts.json')).toMatch(
      /^problem {2}config\/accounts\.json: is not valid JSON at line 1, column \d+: .*\. Fix: Edit config\/accounts\.json/
    );
    expect(lineFor(out, 'OneZero certificate')).toBe(
      'warning  OneZero certificate: not checked, because config/accounts.json cannot be used (its line says why).'
    );
  });

  it('a OneZero account with no certificate file: a problem naming where it looked', async () => {
    const root = makeRoot({ 'config/accounts.json': accountsWith(['oneZero']) });
    const { lines: out } = await lines(doctorChecks(fakedDeps(root), { skipOp: true }));
    expect(lineFor(out, 'OneZero certificate')).toContain(
      `problem  OneZero certificate: the file is missing (${path.join(root, 'config', 'onezero-client.pem')}).`
    );
    expect(process.env[ONE_ZERO_CLIENT_PEM_ENV]).toBe(
      path.join(root, 'config', 'onezero-client.pem')
    );
  });

  it('a certificate file others can open: a warning, from its mode alone', async () => {
    const root = makeRoot({
      'config/accounts.json': accountsWith(['oneZero']),
      'config/onezero-client.pem': PAIR.keyPkcs8 + PAIR.cert,
    });
    const pem = path.join(root, 'config', 'onezero-client.pem');
    fs.chmodSync(pem, 0o644);
    const { lines: out } = await lines(doctorChecks(fakedDeps(root), { skipOp: true }));
    const expected =
      process.platform === 'win32'
        ? /^ok /
        : /^warning {2}OneZero certificate: The OneZero client certificate file .* \(mode 0644\)/;
    expect(lineFor(out, 'OneZero certificate')).toMatch(expected);
    expect(out.join('\n')).not.toContain('PRIVATE KEY');
  });

  it('reads the port once for the port and build checks', async () => {
    let probes = 0;
    const checks = doctorChecks(
      fakedDeps(makeRoot(), {
        probe: async () => {
          probes += 1;
          return { reachable: false, failure: 'refused', detail: 'ECONNREFUSED' };
        },
      }),
      { skipOp: true }
    );
    await lines(checks);
    expect(probes).toBe(1);
  });

  it('a running app built before the checkout changed: the out-of-date warning', async () => {
    const root = makeRoot({ 'src/new.ts': 'export {};\n' });
    const probe = async (): Promise<ProbeOutcome> => ({
      reachable: true,
      body: {
        status: 'ready',
        build: { kind: 'build', commit: null, builtAt: '2020-01-01T00:00:00.000Z' },
      },
    });
    const { lines: out } = await lines(doctorChecks(fakedDeps(root, { probe }), { skipOp: true }));
    expect(lineFor(out, 'Port 1')).toBe(
      'ok       Port 1: this app is already running on it (credentials: ready).'
    );
    expect(lineFor(out, 'Web build')).toBe(
      'warning  Web build: the app already running at http://localhost:1 is out of date: files in ' +
        'this checkout changed after it was built (2020-01-01 00:00 UTC). Fix: stop that app ' +
        '(Ctrl-C in its terminal), then run npm run app -- --build.'
    );
  });

  it('a build on disk newer than every source is ok', async () => {
    const root = makeRoot({ 'src/a.ts': 'export {};\n' });
    const buildId = path.join(root, 'web', '.next', 'BUILD_ID');
    fs.mkdirSync(path.dirname(buildId), { recursive: true });
    fs.writeFileSync(buildId, 'x');
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(buildId, later, later);
    const { lines: out } = await lines(doctorChecks(fakedDeps(root), { skipOp: true }));
    expect(lineFor(out, 'Web build')).toBe(
      'ok       Web build: web/.next is newer than every file it is built from.'
    );
  });

  it('the vaults and items come from the same settings the app reads', async () => {
    process.env['YNAB_SYNC_OP_VAULT'] = 'Other-Vault';
    try {
      const op = itemListing();
      const config = JSON.parse(accountsWith(['max', 'oneZero'])) as Record<string, unknown>;
      const root = makeRoot({
        'config/accounts.json': JSON.stringify({
          ...config,
          logins: { Max: { vault: 'Family', item: 'Max (Alex)' } },
        }),
      });
      const { lines: out } = await lines(
        doctorChecks(fakedDeps(root, { exec: op.exec }), { skipOp: false })
      );
      expect(op.calls.filter((args) => args[1] === 'list').map((args) => args[3])).toEqual([
        'Other-Vault',
        'Family',
      ]);
      expect(lineFor(out, '1Password')).toContain(
        'no item "Max (Alex)" in vault "Family" (the login "Max")'
      );
    } finally {
      delete process.env['YNAB_SYNC_OP_VAULT'];
    }
  });
});

describe('nodeDoctorDeps, the real effects', () => {
  it('probes the port it is given, and reads a closed one as free', async () => {
    const port = await closedPort();
    const outcome = await nodeDoctorDeps(makeRoot(), { port }).probe();
    expect(outcome).toMatchObject({ reachable: false, failure: 'refused' });
  });

  it('runs op through the bounded runner, SIGKILL at 120 s, by the name op, starting nothing', async () => {
    const calls: Array<{
      file: string;
      args: readonly string[];
      options: Record<string, unknown>;
    }> = [];
    const restoreRunner = __setOpProcessRunnerForTests((file, args, options) => {
      calls.push({ file, args, options: { ...options } });
      return LISTING;
    });
    try {
      const deps = {
        ...nodeDoctorDeps(makeRoot()),
        probe: notListening,
        launchChrome: async () => undefined,
      };
      const [op] = doctorChecks(deps, { skipOp: false }).slice(-1);
      expect(await op?.run()).toMatchObject({ status: 'ok' });
    } finally {
      restoreRunner();
    }
    expect(calls).toEqual([
      {
        file: 'op',
        args: ['item', 'list', '--vault', VAULT, '--format', 'json'],
        options: {
          encoding: 'utf-8',
          stdio: 'pipe',
          timeout: OP_TIMEOUT_MS,
          killSignal: 'SIGKILL',
        },
      },
    ]);
  });

  it('in demo mode the 1Password check is refused and the runner is never called', async () => {
    const calls: string[] = [];
    const restoreRunner = __setOpProcessRunnerForTests((file) => {
      calls.push(file);
      return '[]';
    });
    process.env[DEMO_ENV] = '1';
    try {
      const deps = nodeDoctorDeps(makeRoot());
      expect(deps.demo).toBe(true);
      const [op] = doctorChecks(deps, { skipOp: false }).slice(-1);
      expect(op?.notice).toBeUndefined();
      expect(await op?.run()).toMatchObject({
        status: 'problem',
        detail: 'not checked: YNAB_SYNC_DEMO=1 is set, and demo mode never runs 1Password (op).',
      });
    } finally {
      restoreRunner();
    }
    expect(calls).toEqual([]);
  });

  it('launches the real Puppeteer from this checkout, which finds no Chrome in an empty cache', async () => {
    await expect(nodeDoctorDeps(process.cwd()).launchChrome()).rejects.toThrow(
      /^Could not find Chrome \(ver\. /
    );
  });

  it('reads the install, the Node requirement, the build time and the source times from the root', () => {
    const root = makeRoot({ 'node_modules/.package-lock.json': '{}', 'src/a.ts': 'x' });
    const deps = nodeDoctorDeps(root);
    expect(deps.installed()).toBe(true);
    expect(nodeDoctorDeps(makeRoot()).installed()).toBe(false);
    expect(deps.nodeRequirement()).toEqual({ engines: '>=22.0.0', nvmrc: '26' });
    expect(deps.readInstall().unpatched).toEqual([]);
    expect(deps.buildIdMtimeMs()).toBeNull();
    expect(deps.newestSourceMtimeMs()).toBeGreaterThan(0);
    expect(deps.checkout().commit).toBeNull();
    expect(deps.nodeVersion).toBe(process.version);
    expect(deps.platform).toBe(process.platform);
  });

  it('the committed example accounts file passes the real reader', async () => {
    const root = makeRoot({
      'config/accounts.json': JSON.stringify(readConfigJson('accounts.example.json')),
    });
    const read = await nodeDoctorDeps(root).readConfig('accounts');
    expect(read.status).toBe('ok');
  });
});

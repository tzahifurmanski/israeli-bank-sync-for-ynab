import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentFilePath, agentPlist } from './service.js';
import { runService, type ServiceDeps } from './service-command.js';

let tmp: string;
let home: string;
let root: string;
let lines: string[];
let calls: string[][];
let loaded: boolean;
let questions: string[];

function deps(overrides: Partial<ServiceDeps> = {}): ServiceDeps {
  return {
    rootDir: root,
    homeDir: home,
    platform: 'darwin',
    uid: 501,
    env: { PATH: path.join(tmp, 'tools') },
    out: (line) => lines.push(line),
    confirm: (question) => {
      questions.push(question);
      return Promise.resolve(true);
    },
    launchctl: (args) => {
      calls.push(args);
      if (args[0] === 'print') return loaded ? 0 : 113;
      loaded = false;
      return 0;
    },
    appAnswers: () => Promise.resolve(false),
    ...overrides,
  };
}

/** Every file and link under the temporary directory. */
function everything(dir = tmp): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? everything(full) : [path.relative(tmp, full)];
  });
}

const output = (): string => lines.join('\n');

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'service-')));
  home = path.join(tmp, 'home');
  root = path.join(tmp, 'checkout');
  fs.mkdirSync(path.join(tmp, 'tools'), { recursive: true });
  fs.mkdirSync(home);
  fs.mkdirSync(root);
  for (const tool of ['node', 'op']) {
    fs.writeFileSync(path.join(tmp, 'tools', tool), '', { mode: 0o755 });
  }
  lines = [];
  calls = [];
  questions = [];
  loaded = false;
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('install', () => {
  it('prints the file, asks, and then writes exactly what it printed', async () => {
    let writtenWhenAsked = true;
    const code = await runService(
      'install',
      deps({
        confirm: () => {
          writtenWhenAsked = fs.existsSync(agentFilePath(home));
          expect(output()).toContain(agentFilePath(home));
          expect(output()).toContain(agentPlist(root));
          return Promise.resolve(true);
        },
      })
    );

    expect(code).toBe(0);
    expect(writtenWhenAsked).toBe(false);
    expect(fs.readFileSync(agentFilePath(home), 'utf8')).toBe(agentPlist(root));
    expect(fs.statSync(agentFilePath(home)).mode & 0o022).toBe(0);
  });

  it('writes nothing when the answer is no', async () => {
    const before = everything();

    const code = await runService('install', deps({ confirm: () => Promise.resolve(false) }));

    expect(code).toBe(1);
    expect(everything()).toEqual(before);
    expect(fs.existsSync(path.join(root, 'data'))).toBe(false);
  });

  it('links node and op inside the checkout and makes the log folder', async () => {
    await runService('install', deps());

    const bin = path.join(root, 'data', 'service', 'bin');
    expect(fs.readlinkSync(path.join(bin, 'node'))).toBe(path.join(tmp, 'tools', 'node'));
    expect(fs.readlinkSync(path.join(bin, 'op'))).toBe(path.join(tmp, 'tools', 'op'));
    expect(fs.statSync(path.join(root, 'data', 'logs')).isDirectory()).toBe(true);
  });

  it('can be run again, and skips node_modules/.bin when it looks for the tools', async () => {
    const shim = path.join(root, 'node_modules', '.bin');
    fs.mkdirSync(shim, { recursive: true });
    fs.writeFileSync(path.join(shim, 'node'), '', { mode: 0o755 });
    const env = { PATH: [shim, path.join(tmp, 'tools')].join(path.delimiter) };

    await runService('install', deps({ env }));
    const code = await runService('install', deps({ env }));

    expect(code).toBe(0);
    expect(fs.readlinkSync(path.join(root, 'data', 'service', 'bin', 'node'))).toBe(
      path.join(tmp, 'tools', 'node')
    );
  });

  it('says so when op is not found, and still installs', async () => {
    fs.rmSync(path.join(tmp, 'tools', 'op'));

    const code = await runService('install', deps());

    expect(code).toBe(0);
    expect(output()).toContain('op was not found');
    expect(fs.existsSync(path.join(root, 'data', 'service', 'bin', 'op'))).toBe(false);
  });

  it('refuses without node on the PATH', async () => {
    const code = await runService('install', deps({ env: {} }));

    expect(code).toBe(1);
    expect(fs.existsSync(agentFilePath(home))).toBe(false);
  });

  it('names the shell variables the service will not see, never their values', async () => {
    await runService(
      'install',
      deps({ env: { PATH: path.join(tmp, 'tools'), YNAB_BUDGET_ID: 'invented-value' } })
    );

    expect(output()).toContain('YNAB_BUDGET_ID');
    expect(output()).not.toContain('invented-value');
  });

  it('leaves the agent of another checkout alone', async () => {
    const other = path.join(tmp, 'other');
    fs.mkdirSync(other);
    fs.mkdirSync(path.dirname(agentFilePath(home)), { recursive: true });
    fs.writeFileSync(agentFilePath(home), agentPlist(other));

    expect(await runService('install', deps())).toBe(1);
    expect(await runService('uninstall', deps())).toBe(1);
    expect(fs.readFileSync(agentFilePath(home), 'utf8')).toBe(agentPlist(other));
    expect(output()).toContain(other);
  });

  it('replaces the agent of a checkout that is gone', async () => {
    fs.mkdirSync(path.dirname(agentFilePath(home)), { recursive: true });
    fs.writeFileSync(agentFilePath(home), agentPlist(path.join(tmp, 'gone')));

    expect(await runService('install', deps())).toBe(0);
    expect(fs.readFileSync(agentFilePath(home), 'utf8')).toBe(agentPlist(root));
  });
});

describe('uninstall', () => {
  it('stops the loaded agent and leaves no file behind', async () => {
    const before = everything();
    await runService('install', deps());
    fs.writeFileSync(path.join(root, 'data', 'logs', 'service.log'), 'output\n');
    loaded = true;

    const code = await runService('uninstall', deps());

    expect(code).toBe(0);
    expect(calls).toContainEqual(['bootout', 'gui/501/local.israeli-bank-sync-for-ynab']);
    expect(everything()).toEqual(before);
    expect(fs.existsSync(path.join(root, 'data', 'service'))).toBe(false);
  });

  it('does not stop an agent that is not loaded, and is fine with nothing installed', async () => {
    expect(await runService('uninstall', deps())).toBe(0);
    expect(calls.filter(([verb]) => verb === 'bootout')).toEqual([]);
  });

  it('says so when the agent could not be stopped', async () => {
    await runService('install', deps());

    const code = await runService(
      'uninstall',
      deps({ launchctl: (args) => (args[0] === 'print' ? 0 : 5) })
    );

    expect(code).toBe(1);
    expect(output()).toContain('could not stop');
    expect(fs.existsSync(agentFilePath(home))).toBe(false);
  });
});

describe('status', () => {
  it('says when nothing is installed', async () => {
    expect(await runService('status', deps())).toBe(0);
    expect(output()).toContain('not installed');
  });

  it('says whether it is installed, loaded and answering, and changes nothing', async () => {
    await runService('install', deps());
    const before = everything();
    lines = [];
    loaded = true;

    await runService('status', deps({ appAnswers: () => Promise.resolve(true) }));

    expect(output()).toContain(`installed: ${agentFilePath(home)}`);
    expect(output()).toContain('loaded: yes');
    expect(output()).toContain('answering on port 3141: yes');
    expect(everything()).toEqual(before);
  });

  it('says when the installed file is out of date', async () => {
    await runService('install', deps());
    fs.appendFileSync(agentFilePath(home), '\n');

    await runService('status', deps());

    expect(output()).toContain('differs');
  });
});

it('refuses on a system that has no launchd', async () => {
  expect(await runService('install', deps({ platform: 'linux' }))).toBe(1);
  expect(questions).toEqual([]);
  expect(output()).toContain('macOS');
});

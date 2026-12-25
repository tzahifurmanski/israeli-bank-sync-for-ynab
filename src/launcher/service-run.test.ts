import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runServiceStart, SERVICE_LOG_MAX_BYTES, type ServiceStartDeps } from './service-run.js';

let root: string;
let lines: string[];
let spawned: Array<{ command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }>;

function deps(overrides: Partial<ServiceStartDeps> = {}): ServiceStartDeps {
  return {
    rootDir: root,
    nodePath: '/runtime/node',
    env: { PATH: '/usr/bin' },
    out: (line) => lines.push(line),
    probe: () => Promise.resolve({ reachable: false, failure: 'refused', detail: 'ECONNREFUSED' }),
    start: (command) => {
      spawned.push(command);
    },
    ...overrides,
  };
}

const logFile = (): string => path.join(root, 'data', 'logs', 'service.log');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'service-run-'));
  fs.mkdirSync(path.join(root, 'web', '.next'), { recursive: true });
  fs.writeFileSync(path.join(root, 'web', '.next', 'BUILD_ID'), 'id');
  lines = [];
  spawned = [];
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('the service start', () => {
  it('starts the server on loopback, with node, the linked tools first on PATH', async () => {
    expect(await runServiceStart(deps())).toBeNull();

    expect(spawned).toEqual([
      {
        command: '/runtime/node',
        args: [
          path.join(root, 'node_modules', '.bin', 'next'),
          'start',
          '-p',
          '3141',
          '-H',
          '127.0.0.1',
        ],
        cwd: path.join(root, 'web'),
        env: {
          PATH: [path.join(root, 'data', 'service', 'bin'), '/usr/bin'].join(path.delimiter),
          NEXT_TELEMETRY_DISABLED: '1',
        },
      },
    ]);
  });

  it.each([
    ['this app', { reachable: true as const, body: { status: 'ready' } }],
    ['something else', { reachable: true as const, body: 'hello' }],
    ['a slow listener', { reachable: false as const, failure: 'timeout' as const, detail: '' }],
  ])('leaves the port to %s, and exits 0 so launchd does not retry', async (_who, outcome) => {
    expect(await runServiceStart(deps({ probe: () => Promise.resolve(outcome) }))).toBe(0);

    expect(spawned).toEqual([]);
    expect(lines.join('\n')).toContain('3141');
  });

  it('starts when the probe failed for another reason', async () => {
    const probe = () =>
      Promise.resolve({ reachable: false as const, failure: 'other' as const, detail: 'x' });

    expect(await runServiceStart(deps({ probe }))).toBeNull();
    expect(spawned).toHaveLength(1);
  });

  it('says what to run when there is no build, and never builds', async () => {
    fs.rmSync(path.join(root, 'web', '.next'), { recursive: true });

    expect(await runServiceStart(deps())).toBe(0);
    expect(spawned).toEqual([]);
    expect(lines.join('\n')).toContain('npm run build');
  });

  it('says when the build is older than the sources, and starts it', async () => {
    fs.mkdirSync(path.join(root, 'src'));
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(root, 'src'), later, later);
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), '');
    fs.utimesSync(path.join(root, 'src', 'a.ts'), later, later);

    expect(await runServiceStart(deps())).toBeNull();
    expect(lines.join('\n')).toContain('older than the sources');
  });

  it('empties its own output file once it has grown too large, and not before', async () => {
    fs.mkdirSync(path.dirname(logFile()), { recursive: true });
    fs.writeFileSync(logFile(), 'x'.repeat(SERVICE_LOG_MAX_BYTES));
    await runServiceStart(deps());
    expect(fs.statSync(logFile()).size).toBe(SERVICE_LOG_MAX_BYTES);

    fs.appendFileSync(logFile(), 'x');
    await runServiceStart(deps());
    expect(fs.statSync(logFile()).size).toBe(0);
  });
});

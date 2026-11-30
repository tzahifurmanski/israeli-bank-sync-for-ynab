import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEMO_OP_REFUSED,
  OP_TIMEOUT_MS,
  OpTimeoutError,
  __opExecWithTimeoutForTests,
  __setOpProcessRunnerForTests,
  defaultExec,
} from './op-exec.js';
import { DEMO_ENV } from '../sync/demo-mode.js';

// DECISIONS #130: every `op` call is bounded; in demo mode none runs at all (DECISIONS #129).
// These run REAL child processes, a stub executable named `op` in a temp directory, always
// called by its ABSOLUTE path. Never by the bare name `op`: under Jest the test's `process.env`
// is a sandboxed copy, so a PATH set here does not reach `execFileSync`, and the bare name would
// run the machine's real 1Password CLI.
const posixOnly = process.platform === 'win32' ? describe.skip : describe;

posixOnly('the op runner (real child processes)', () => {
  let binDir = '';
  let stubCount = 0;

  /**
   * A fresh executable `<tmp>/<n>/op` running `body` as a POSIX shell script; its absolute path.
   * It is run once first (`op warm` exits at once): macOS checks a new executable on its first
   * run, which can take longer than a short bound, and a stub killed before it reached its own
   * `trap` would prove nothing about a child that ignores SIGTERM.
   */
  function stubOp(body: string): string {
    stubCount += 1;
    const dir = path.join(binDir, String(stubCount));
    fs.mkdirSync(dir);
    const file = path.join(dir, 'op');
    fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = warm ]; then exit 0; fi\n${body}\n`, {
      mode: 0o755,
    });
    defaultExec(file, ['warm']);
    return file;
  }

  beforeAll(() => {
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibs-op-stub-'));
  });
  afterAll(() => {
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  it('bounds every call at 120 seconds, one named constant', () => {
    expect(OP_TIMEOUT_MS).toBe(120_000);
  });

  it('stops an op that never answers, even one that ignores SIGTERM, within its bound', () => {
    // Prints a value-looking line first, then hangs the way an op waiting on a prompt does.
    const op = stubOp(`printf 'ibs-stub-concealed-value\\n'\ntrap '' TERM\nexec sleep 30`);
    const exec = __opExecWithTimeoutForTests(300);

    const began = performance.now();
    let caught: unknown;
    try {
      exec(op, ['read', 'op://Vault/Item/credentials']);
    } catch (error) {
      caught = error;
    }
    const elapsed = performance.now() - began;

    expect(caught).toBeInstanceOf(OpTimeoutError);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(2000);
    const error = caught as OpTimeoutError;
    expect(error.message).toBe(
      '1Password did not answer within 0.3 seconds, so the app stopped waiting. If 1Password ' +
        'asked you to approve access, approve it (or unlock the 1Password app), then retry.'
    );
    expect(error.timeoutMs).toBe(300);
    // Nothing the child wrote is carried: not in the message, not as a cause.
    expect(error.message).not.toContain('ibs-stub-concealed-value');
    expect(error.cause).toBeUndefined();
    expect(Object.keys(error)).not.toContain('stdout');
  });

  it('passes a call that answers in time straight through, input on stdin', () => {
    const op = stubOp('cat');
    expect(defaultExec(op, ['item', 'create', '--template', '/dev/stdin'], '{"title":"T"}')).toBe(
      '{"title":"T"}'
    );
  });

  // DECISIONS #129: in demo mode the ONE `op` runner refuses to run anything, before it
  // spawns, and before the bound (#130). The stub would print `ran` if it were ever run, so a
  // runner that spawned fails these tests instead of reaching anything.
  describe('in demo mode', () => {
    const before = process.env[DEMO_ENV];
    afterEach(() => {
      if (before === undefined) delete process.env[DEMO_ENV];
      else process.env[DEMO_ENV] = before;
    });

    it('throws before running anything, the bounded seam included', () => {
      const op = stubOp('echo ran');
      process.env[DEMO_ENV] = '1';
      expect(() => defaultExec(op, ['read', 'op://YNAB-Automation/item/field'])).toThrow(
        DEMO_OP_REFUSED
      );
      expect(() => __opExecWithTimeoutForTests(300)(op, ['whoami'])).toThrow(DEMO_OP_REFUSED);
      expect(() => defaultExec(path.join(binDir, 'no-such-command'), [])).toThrow(DEMO_OP_REFUSED);
    });

    it('positive control: with demo mode off the same calls do run', () => {
      const op = stubOp('echo ran');
      delete process.env[DEMO_ENV];
      expect(defaultExec(op, ['read', 'op://YNAB-Automation/item/field'])).toBe('ran\n');
      expect(__opExecWithTimeoutForTests(5000)(op, ['whoami'])).toBe('ran\n');
      expect(() => defaultExec(path.join(binDir, 'no-such-command'), [])).toThrow(/ENOENT/);
    });

    it('only the exact value 1 turns it on', () => {
      const op = stubOp('echo ran');
      for (const value of ['true', '0', '', 'yes']) {
        process.env[DEMO_ENV] = value;
        expect(defaultExec(op, [])).toBe('ran\n');
      }
    });
  });

  it("rethrows op's own failure as it was, not as a timeout", () => {
    const op = stubOp(`echo '"Item" isn'"'"'t an item in the "Vault" vault.' >&2\nexit 1`);
    let caught: unknown;
    try {
      defaultExec(op, ['item', 'get', 'Item']);
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeInstanceOf(OpTimeoutError);
    expect((caught as { message?: unknown }).message).toMatch(/isn't an item/);
  });
});

// The PRODUCTION runner's own options, seen through the process-runner seam, so
// dropping the bound from `defaultExec` fails a test. No process is started here.
describe('defaultExec passes the bound to the process it runs', () => {
  type Captured = { file: string; args: readonly string[]; options: Record<string, unknown> };
  function capture(answer: () => string): { calls: Captured[]; restore: () => void } {
    const calls: Captured[] = [];
    const restore = __setOpProcessRunnerForTests((file, args, options) => {
      calls.push({ file, args, options: { ...options } });
      return answer();
    });
    return { calls, restore };
  }

  it('runs with timeout OP_TIMEOUT_MS, SIGKILL at the bound, pipes, utf-8, input on stdin', () => {
    const { calls, restore } = capture(() => 'answer');
    try {
      expect(defaultExec('op', ['item', 'list'], 'stdin-text')).toBe('answer');
    } finally {
      restore();
    }
    expect(calls).toEqual([
      {
        file: 'op',
        args: ['item', 'list'],
        options: {
          encoding: 'utf-8',
          stdio: 'pipe',
          timeout: OP_TIMEOUT_MS,
          killSignal: 'SIGKILL',
          input: 'stdin-text',
        },
      },
    ]);
  });

  it("turns the runner's ETIMEDOUT into the 120-second OpTimeoutError, nothing of its output", () => {
    const { restore } = capture(() => {
      throw Object.assign(new Error('spawnSync op ETIMEDOUT'), {
        code: 'ETIMEDOUT',
        stdout: 'ibs-stub-concealed-value',
      });
    });
    let caught: unknown;
    try {
      defaultExec('op', ['read', 'op://V/I/credentials']);
    } catch (error) {
      caught = error;
    } finally {
      restore();
    }
    expect(caught).toBeInstanceOf(OpTimeoutError);
    expect((caught as Error).message).toMatch(/^1Password did not answer within 120 seconds/);
    expect((caught as Error).message).not.toContain('ibs-stub-concealed-value');
  });

  it('in demo mode the runner is never called', () => {
    const before = process.env[DEMO_ENV];
    const { calls, restore } = capture(() => 'answer');
    process.env[DEMO_ENV] = '1';
    try {
      expect(() => defaultExec('op', ['whoami'])).toThrow(DEMO_OP_REFUSED);
    } finally {
      restore();
      if (before === undefined) delete process.env[DEMO_ENV];
      else process.env[DEMO_ENV] = before;
    }
    expect(calls).toEqual([]);
  });
});

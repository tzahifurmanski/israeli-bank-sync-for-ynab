import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workerCommand } from '../sync/worker-command.js';

/**
 * The YNAB MCP server's bootstrap passes the environment's write mode on (DECISIONS #148).
 *
 * `mcp-servers/ynab/src/tools.test.ts` pins the write rule (`writeModeFromEnv`, `listTools`,
 * `handleToolCall`), but nothing there would fail if `index.ts` passed `{ writeMode: 'on' }`
 * instead of what the environment asks for. This runs the REAL server over stdio, from its
 * source with tsx's loader (as the app spawns its worker), and speaks MCP to it: `initialize`,
 * `tools/list`, and a `tools/call` of `ynab_create_transactions`, in five environments.
 *
 * Nothing leaves this machine and the real 1Password CLI never runs: the child's `PATH` is one
 * absolute directory holding a stub `op` that records its arguments and fails, and the token
 * reference names an item that does not exist. With writes on, the call gets past the gate and
 * stops at that stub, before any request to YNAB. Every child is in a process group of its own,
 * bounded by a timer that SIGKILLs the group.
 *
 * Repo root = `process.cwd()` (as in the other `src/ci` tests).
 */

const ROOT = process.cwd();
/** `--import <file URL of tsx's loader>`, as the app's own worker command loads it. */
const TSX_IMPORT = workerCommand(ROOT).args.slice(0, 2);
const ENTRY = path.join(ROOT, 'mcp-servers', 'ynab', 'src', 'index.ts');
/** A reference in the right shape that no vault holds. */
const TOKEN_REF = 'op://No-Such-Vault/no-such-item/password';
/** A child still running after this is killed, and the test fails on its result. */
const SPAWN_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = SPAWN_TIMEOUT_MS + 10_000;

const OFF =
  'Error: ynab_create_transactions is disabled: this server is read-only unless YNAB_MCP_ALLOW_WRITES=1 is set in its environment. Set it and restart the server to allow writes; they reach the budget with no review step.';
const LOCKED =
  'Error: ynab_create_transactions is disabled: YNAB_MCP_READ_ONLY=1 keeps this server read-only, even with YNAB_MCP_ALLOW_WRITES=1. To allow writes, remove YNAB_MCP_READ_ONLY, set YNAB_MCP_ALLOW_WRITES=1 and restart the server.';
const READERS = [
  'ynab_get_budgets',
  'ynab_get_accounts',
  'ynab_get_categories',
  'ynab_get_transactions',
  'ynab_get_payees',
  'ynab_get_payee_transactions',
];
const WRITERS = ['ynab_create_transactions', 'ynab_update_transaction'];

let tmp: string;
let binDir: string;
let opLog: string;
const liveGroups = new Set<number>();

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ynab-mcp-write-mode-'));
  binDir = path.join(tmp, 'bin');
  opLog = path.join(tmp, 'op-calls.log');
  fs.mkdirSync(binDir);
  // The stub `op`: records its arguments and fails, like an item that does not exist. It needs
  // nothing from PATH (`printf` is a shell builtin).
  fs.writeFileSync(
    path.join(binDir, 'op'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${opLog}'\nexit 1\n`,
    { mode: 0o755 }
  );
});

afterEach(() => {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  liveGroups.clear();
  fs.rmSync(opLog, { force: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Session {
  serverName: unknown;
  tools: string[];
  /** The `tools/call` result as the server sent it. */
  call: Record<string, unknown>;
  stderr: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The text of a tool result's first content item, or '' when it has none. */
function firstText(result: Record<string, unknown>): string {
  const first: unknown = Array.isArray(result.content) ? result.content[0] : undefined;
  return isRecord(first) && typeof first.text === 'string' ? first.text : '';
}

/**
 * Start the real server with `extraEnv`, send `initialize`, `tools/list` and one
 * `tools/call`, and collect the three answers. The server is SIGKILLed once they are in, or at
 * the bound.
 */
function runSession(extraEnv: Record<string, string>): Promise<Session> {
  const child = spawn(process.execPath, [...TSX_IMPORT, ENTRY], {
    cwd: ROOT,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: binDir, HOME: tmp, TMPDIR: tmp, YNAB_TOKEN_REF: TOKEN_REF, ...extraEnv },
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error('child failed to spawn');
  liveGroups.add(pid);
  const answers = new Map<number, unknown>();
  let partial = '';
  let stderr = '';
  const kill = (): void => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };
  child.stdout.on('data', (chunk: Buffer) => {
    partial += chunk.toString('utf8');
    let nl: number;
    while ((nl = partial.indexOf('\n')) >= 0) {
      const line = partial.slice(0, nl).trim();
      partial = partial.slice(nl + 1);
      if (line === '') continue;
      const message: unknown = JSON.parse(line);
      if (isRecord(message) && typeof message.id === 'number') answers.set(message.id, message);
      if (answers.has(3)) kill();
    }
  });
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  child.stdin.on('error', () => undefined);
  const send = (message: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  send({
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'write-mode-test', version: '0' },
    },
  });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list', params: {} });
  send({
    id: 3,
    method: 'tools/call',
    params: {
      name: 'ynab_create_transactions',
      arguments: {
        budgetId: 'last-used',
        transactions: [
          { account_id: 'aa000002-0000-4000-8000-000000000002', date: '2026-01-02', amount: -1000 },
        ],
      },
    },
  });
  const killer = setTimeout(kill, SPAWN_TIMEOUT_MS);
  return new Promise((resolve, reject) => {
    child.on('error', (err) => {
      clearTimeout(killer);
      reject(err);
    });
    child.on('close', () => {
      clearTimeout(killer);
      liveGroups.delete(pid);
      const result = (id: number): Record<string, unknown> => {
        const answer = answers.get(id);
        const value = isRecord(answer) ? answer.result : undefined;
        if (!isRecord(value)) {
          throw new Error(`no result for request ${id}; stderr: ${stderr.slice(0, 2000)}`);
        }
        return value;
      };
      try {
        const init = result(1);
        const list = result(2);
        const tools = Array.isArray(list.tools) ? list.tools : [];
        resolve({
          serverName: isRecord(init.serverInfo) ? init.serverInfo.name : undefined,
          tools: tools.flatMap((tool: unknown) =>
            isRecord(tool) && typeof tool.name === 'string' ? [tool.name] : []
          ),
          call: result(3),
          stderr,
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

const opCalls = (): string[] =>
  fs.existsSync(opLog) ? fs.readFileSync(opLog, 'utf8').trimEnd().split('\n') : [];

describe('the real YNAB MCP server over stdio', () => {
  it.each([
    ['both unset', {}, OFF],
    ['YNAB_MCP_ALLOW_WRITES=true (not 1)', { YNAB_MCP_ALLOW_WRITES: 'true' }, OFF],
    [
      'both set to 1 (read-only wins)',
      { YNAB_MCP_ALLOW_WRITES: '1', YNAB_MCP_READ_ONLY: '1' },
      LOCKED,
    ],
    ['YNAB_MCP_READ_ONLY=1 alone', { YNAB_MCP_READ_ONLY: '1' }, LOCKED],
  ])(
    '%s: lists the six readers and refuses a write before 1Password',
    async (_label, env, refusal) => {
      const session = await runSession(env);
      expect(session.serverName).toBe('israeli-bank-sync-ynab');
      expect(session.tools).toEqual(READERS);
      expect(session.call).toEqual({ content: [{ type: 'text', text: refusal }], isError: true });
      expect(opCalls()).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'YNAB_MCP_ALLOW_WRITES=1: lists all eight and lets the write past the gate',
    async () => {
      const session = await runSession({ YNAB_MCP_ALLOW_WRITES: '1' });
      expect(session.tools).toEqual(expect.arrayContaining([...READERS, ...WRITERS]));
      expect(session.tools).toHaveLength(8);
      // Past the gate, the client asks 1Password for the token: the stub, which fails, so the
      // call ends there with no request to YNAB.
      const text = firstText(session.call);
      expect(session.call.isError).toBe(true);
      expect(text).toContain('Failed to fetch YNAB access token from 1Password');
      expect(text).not.toContain('is disabled');
      expect(opCalls()).toEqual([`read ${TOKEN_REF}`]);
    },
    TEST_TIMEOUT_MS
  );
});

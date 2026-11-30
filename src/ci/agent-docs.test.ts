import { describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { PRODUCT_NAME } from '../sync/product.js';
import { APP_PORT, DEFAULT_DEMO_PORT, parseDemoArgs } from '../launcher/demo-args.js';
import { TOOLS as REVIEW_TOOLS } from '../../mcp-servers/review/src/tools.js';
import { APP_URL_ENV, resolveAppUrl } from '../../mcp-servers/review/src/app-url.js';
import {
  ALLOW_WRITES_ENV,
  READ_ONLY_ENV,
  TOOLS as YNAB_TOOLS,
  writeModeFromEnv,
} from '../../mcp-servers/ynab/src/tools.js';

/**
 * Agent documents guard (DECISIONS #143).
 *
 * `llms.txt`, the README's "For AI agents" section and `docs/agents.md` are what an AI agent, or
 * the person setting one up, reads first. Each says things the code decides, so each is held to
 * the code here rather than to a second hard-coded copy:
 *
 *   1. `llms.txt` exists in the llmstxt.org shape (an H1 with the product name, a blockquote
 *      summary, `##` sections of links), stays short, and every link in it is relative and
 *      resolves. It names each MCP server by the name the server reports in its handshake (read
 *      from the server's `index.ts`), linked to that server's README.
 *   2. Every JSON block in the agent documents parses, and so does every TOML block (a small
 *      subset parser: tables, strings and string arrays; any other line fails). Every server
 *      entry in a JSON, TOML or `claude mcp add` snippet runs `node` on
 *      `mcp-servers/<server>/dist/index.js`, under its own key, for a workspace whose
 *      `package.json` `main` and `tsconfig.json` build that file from `src/index.ts`. No build
 *      is needed. The README's Claude Code block is `.mcp.json.example`, and no agent document
 *      points at a Claude Code settings file for the servers (Claude Code reads none there).
 *   3. Every snippet that registers the YNAB server leaves its writes off and locked as the
 *      server reads it (`writeModeFromEnv` gives `locked`: `YNAB_MCP_READ_ONLY=1`), and none
 *      sets `YNAB_MCP_ALLOW_WRITES`, because each one also hands the agent the review server's
 *      bank text (DECISIONS #148). Every document names the opt-in, and every value it gives
 *      either variable is one the server reads the way the document means it. Every review
 *      server address is one `resolveAppUrl` accepts.
 *   4. The walkthrough names only tools the servers have, names every review tool, and shows a
 *      `review_propose` call whose keys the tool's own input schema takes. Every
 *      `npm run demo -- …` they show parses, and the ports they name are the demo's and the app's.
 *
 * What this cannot check is whether a client still reads its format the way the README says:
 * that was checked by hand against each client (DECISIONS #143). Pure fs, repo root =
 * `process.cwd()`. Run via `npm run test:sync -- src/ci/agent-docs.test.ts`.
 */

const ROOT = process.cwd();
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

const LLMS_FILE = 'llms.txt';
const AGENTS_DOC = 'docs/agents.md';
/** llmstxt.org asks for a short file; past this it has turned into a second README. */
const LLMS_MAX_LINES = 60;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The text of a `## <title>` section: from its heading to the next `## ` heading or the end. */
function section(markdown: string, title: string): string {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.trim() === `## ${title}`);
  if (start === -1) throw new Error(`no "## ${title}" section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

/** The agent documents, by name: what an agent setting up the servers reads. */
function agentDocs(): Map<string, string> {
  return new Map([
    ['README.md#for-ai-agents', section(read('README.md'), 'For AI agents')],
    [AGENTS_DOC, read(AGENTS_DOC)],
  ]);
}

interface CodeBlock {
  where: string;
  lang: string;
  body: string;
}

/** The fenced code blocks of a markdown text, with their language tag. */
function codeBlocks(where: string, markdown: string): CodeBlock[] {
  return [...markdown.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].map((match, index) => ({
    where: `${where} block ${index + 1}`,
    lang: match[1] ?? '',
    body: (match[2] ?? '').replace(/\n$/, ''),
  }));
}

function allBlocks(): CodeBlock[] {
  return [...agentDocs()].flatMap(([where, text]) => codeBlocks(where, text));
}

/**
 * The TOML the Codex snippet uses, and nothing more: `[a.b]` tables of bare keys, and
 * `key = "string"` or `key = ["string", …]` lines. Any other line throws, so a snippet that
 * grows past what this checks fails instead of passing unread.
 */
function parseTomlSubset(body: string): Record<string, unknown> {
  const rootTable: Record<string, unknown> = {};
  let table = rootTable;
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const header = /^\[([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\]$/.exec(line);
    if (header?.[1]) {
      table = rootTable;
      for (const key of header[1].split('.')) {
        const next = table[key] ?? {};
        if (!isRecord(next)) throw new Error(`TOML: [${header[1]}] reopens a value`);
        table[key] = next;
        table = next;
      }
      continue;
    }
    const pair =
      /^([A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|\[\s*(?:"(?:[^"\\]|\\.)*"\s*,?\s*)*\])$/.exec(
        line
      );
    if (!pair?.[1] || pair[2] === undefined) throw new Error(`TOML: unsupported line: ${line}`);
    if (pair[1] in table) throw new Error(`TOML: ${pair[1]} set twice`);
    table[pair[1]] = JSON.parse(pair[2].replace(/,\s*\]$/, ']')) as unknown;
  }
  return rootTable;
}

interface ServerEntry {
  where: string;
  key: string;
  command: unknown;
  args: unknown;
  env: Record<string, string>;
}

function stringRecord(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error('env is not an object');
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (typeof v !== 'string') throw new Error(`env ${key} is not a string`);
      return [key, v];
    })
  );
}

function entriesOf(where: string, servers: unknown): ServerEntry[] {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).map(([key, server]) => {
    const entry = isRecord(server) ? server : {};
    return { where, key, command: entry.command, args: entry.args, env: stringRecord(entry.env) };
  });
}

/** `claude mcp add [--scope s] <name> [-e K=V]… -- <command> <args…>`, one per line. */
function claudeMcpAddEntries(block: CodeBlock): ServerEntry[] {
  return block.body
    .split('\n')
    .filter((line) => /^claude mcp add\b/.test(line.trim()))
    .map((line) => {
      const tokens = line.trim().split(/\s+/).slice(3);
      const separator = tokens.indexOf('--');
      if (separator === -1) throw new Error(`${block.where}: no "--" before the command: ${line}`);
      const options = tokens.slice(0, separator);
      const env: Record<string, string> = {};
      let key = '';
      for (let i = 0; i < options.length; i++) {
        const token = options[i] ?? '';
        if (token === '-e' || token === '--env') {
          const [name, ...value] = (options[++i] ?? '').split('=');
          if (!name || value.length === 0) throw new Error(`${block.where}: bad -e in ${line}`);
          env[name] = value.join('=');
        } else if (token === '-s' || token === '--scope') {
          i++;
        } else if (token.startsWith('-')) {
          throw new Error(`${block.where}: an option this guard does not know: ${token}`);
        } else {
          key = token;
        }
      }
      const [command, ...args] = tokens.slice(separator + 1);
      return { where: block.where, key, command, args, env };
    });
}

/** Every server entry the agent documents' snippets register. */
function serverEntries(): ServerEntry[] {
  return allBlocks().flatMap((block) => {
    if (block.lang === 'json') {
      const data = JSON.parse(block.body) as unknown;
      if (!isRecord(data)) return [];
      return entriesOf(block.where, data.mcpServers ?? data.servers);
    }
    if (block.lang === 'toml')
      return entriesOf(block.where, parseTomlSubset(block.body).mcp_servers);
    if (block.lang === 'bash') return claudeMcpAddEntries(block);
    return [];
  });
}

/**
 * The entry-file forms the snippets may use: relative to the repository root, under a client's
 * workspace variable, or under the placeholder for an absolute path to the clone.
 */
const ENTRY_PATH =
  /^(?:|\$\{workspaceFolder\}\/|\/PATH\/TO\/israeli-bank-sync-for-ynab\/)mcp-servers\/([a-z-]+)\/dist\/index\.js$/;

/** Why `entry` does not run a server this tree builds, or null when it does. */
function entryProblem(entry: ServerEntry): string | null {
  const at = `${entry.where} "${entry.key}"`;
  if (entry.command !== 'node') return `${at}: command must be "node"`;
  if (!Array.isArray(entry.args) || entry.args.length !== 1) return `${at}: args must be one path`;
  const arg: unknown = entry.args[0];
  const server = typeof arg === 'string' ? ENTRY_PATH.exec(arg)?.[1] : undefined;
  if (server === undefined)
    return `${at}: ${String(arg)} is not mcp-servers/<server>/dist/index.js`;
  if (server !== entry.key) return `${at}: registered under "${entry.key}" but runs ${server}`;
  const dir = `mcp-servers/${server}`;
  if (!fs.existsSync(path.join(ROOT, dir, 'package.json'))) return `${at}: no workspace ${dir}`;
  const manifest = JSON.parse(read(`${dir}/package.json`)) as { main?: unknown };
  if (manifest.main !== 'dist/index.js')
    return `${at}: ${dir}/package.json main is not dist/index.js`;
  const tsconfig = JSON.parse(read(`${dir}/tsconfig.json`)) as {
    compilerOptions?: { outDir?: unknown; rootDir?: unknown };
  };
  const { outDir, rootDir } = tsconfig.compilerOptions ?? {};
  if (typeof outDir !== 'string' || path.normalize(outDir) !== 'dist') {
    return `${at}: ${dir}/tsconfig.json does not build into dist`;
  }
  if (typeof rootDir !== 'string' || !fs.existsSync(path.join(ROOT, dir, rootDir, 'index.ts'))) {
    return `${at}: ${dir} has no ${String(rootDir)}/index.ts to build dist/index.js from`;
  }
  return null;
}

/** Each server directory's reported name: the `name` its `index.ts` gives the MCP `Server`. */
function reportedNames(): Map<string, string> {
  return new Map(
    fs
      .readdirSync(path.join(ROOT, 'mcp-servers'))
      .filter((dir) => fs.existsSync(path.join(ROOT, 'mcp-servers', dir, 'src', 'index.ts')))
      .map((dir) => {
        const source = read(`mcp-servers/${dir}/src/index.ts`);
        const name = /new Server\(\s*\{\s*name:\s*'([^']+)'/.exec(source)?.[1];
        if (name === undefined) throw new Error(`mcp-servers/${dir}/src/index.ts: no Server name`);
        return [dir, name];
      })
  );
}

/** The bank server's tool names, from its source: importing it would load the scraper. */
function bankToolNames(): string[] {
  return [
    ...read('mcp-servers/israeli-banks/src/tools.ts').matchAll(/name: '(israeli_banks_[a-z_]+)'/g),
  ].flatMap((match) => match[1] ?? []);
}

/** Every value the text gives the variable `name`: `NAME=v`, `"NAME": "v"`, `NAME = "v"`. */
function envValues(name: string, text: string): string[] {
  const pattern = new RegExp(`\\b${name}(?:=|"\\s*:\\s*"|\\s+=\\s+")([^\\s"\`,)]*)`, 'g');
  return [...text.matchAll(pattern)].map((match) => match[1] ?? '');
}

describe('llms.txt', () => {
  const lines = (): string[] => read(LLMS_FILE).trimEnd().split('\n');
  const links = (): string[] =>
    [...read(LLMS_FILE).matchAll(/\]\(([^)\s]+)\)/g)].flatMap((match) => match[1] ?? []);

  it('opens with the product name, a blockquote summary and sections of links', () => {
    expect(lines()[0]).toBe(`# ${PRODUCT_NAME}`);
    const firstText = lines()
      .slice(1)
      .find((line) => line.trim() !== '');
    expect(firstText).toMatch(/^> \S/);
    expect(lines().filter((line) => line.startsWith('## ')).length).toBeGreaterThanOrEqual(3);
    expect(lines().filter((line) => /^# /.test(line))).toHaveLength(1);
  });

  it(`stays under ${LLMS_MAX_LINES} lines`, () => {
    expect(lines().length).toBeLessThanOrEqual(LLMS_MAX_LINES);
  });

  it('links only relative paths, and every one resolves', () => {
    // Vacuity guard: the file is a list of links.
    expect(links().length).toBeGreaterThan(10);
    expect(links().filter((target) => /^[a-z][a-z0-9+.-]*:|^\/|^#/i.test(target))).toEqual([]);
    expect(
      links().filter((target) => !fs.existsSync(path.join(ROOT, target.replace(/#.*$/, ''))))
    ).toEqual([]);
  });

  it('names each MCP server by the name it reports, linked to its README', () => {
    const names = reportedNames();
    expect(names.size).toBe(3);
    const text = read(LLMS_FILE);
    const missing = [...names]
      .filter(([dir, name]) => !text.includes(`[${name}](mcp-servers/${dir}/README.md)`))
      .map(([dir, name]) => `${name} (mcp-servers/${dir})`);
    expect(missing).toEqual([]);
  });

  it('points at the agent quickstart, AGENTS.md, the API, security, architecture and process', () => {
    for (const target of [
      AGENTS_DOC,
      'AGENTS.md',
      'docs/openapi.yaml',
      'SECURITY.md',
      'docs/ARCHITECTURE.md',
      'docs/DECISIONS.md',
      'docs/process.md',
    ]) {
      expect([target, links().includes(target)]).toEqual([target, true]);
    }
  });
});

describe('MCP snippets in the agent documents', () => {
  it('parses every JSON and TOML block', () => {
    const blocks = allBlocks().filter((block) => block.lang === 'json' || block.lang === 'toml');
    // The README carries the Claude Code JSON; `docs/agents.md` the Cursor, VS Code and Codex (TOML)
    // configurations and the walkthrough's. Both documents are read whole, so a moved snippet is held
    // to the same checks below.
    expect(blocks.filter((block) => block.lang === 'json').length).toBeGreaterThanOrEqual(6);
    expect(blocks.filter((block) => block.lang === 'toml').length).toBeGreaterThanOrEqual(1);
    const broken = blocks.flatMap((block) => {
      try {
        if (block.lang === 'json') JSON.parse(block.body);
        else parseTomlSubset(block.body);
        return [];
      } catch (error) {
        return [`${block.where}: ${error instanceof Error ? error.message : String(error)}`];
      }
    });
    expect(broken).toEqual([]);
  });

  it("runs node on a server entry file the tree builds, under the server's own key", () => {
    const entries = serverEntries();
    // Four clients times three servers, the CLI lines and the walkthrough's demo entries.
    expect(entries.length).toBeGreaterThanOrEqual(16);
    expect(entries.flatMap((entry) => entryProblem(entry) ?? [])).toEqual([]);
    // Every server is shown in every client's form: JSON, TOML and the CLI.
    for (const dir of reportedNames().keys()) {
      expect([dir, entries.filter((entry) => entry.key === dir).length >= 4]).toEqual([dir, true]);
    }
  });

  it("keeps the YNAB server's writes off and locked wherever it registers it", () => {
    const ynab = serverEntries().filter((entry) => entry.key === 'ynab');
    expect(ynab.length).toBeGreaterThanOrEqual(6);
    expect(
      ynab.filter((entry) => writeModeFromEnv(entry.env) !== 'locked').map((entry) => entry.where)
    ).toEqual([]);
    // A snippet a reader copies never comes with the opt-in in it, even locked.
    expect(
      ynab.filter((entry) => ALLOW_WRITES_ENV in entry.env).map((entry) => entry.where)
    ).toEqual([]);
  });

  it('gives the review server only an address it accepts', () => {
    const review = serverEntries().filter((entry) => entry.key === 'review');
    expect(review.length).toBeGreaterThanOrEqual(5);
    const refused = review.flatMap((entry) => {
      const url = entry.env[APP_URL_ENV];
      if (url === undefined) return [`${entry.where}: no ${APP_URL_ENV}`];
      try {
        resolveAppUrl(url);
        return [];
      } catch {
        return [`${entry.where}: ${url}`];
      }
    });
    expect(refused).toEqual([]);
  });

  it('never points a reader at a Claude Code settings file for the servers', () => {
    // Claude Code reads servers from `.mcp.json` and `claude mcp add`, not from a settings file
    // (DECISIONS #143); the docs once said `~/.claude/settings.local.json`.
    const files = [
      'README.md',
      'AGENTS.md',
      // It carries the note on where Claude Code reads the MCP servers from.
      'CLAUDE.md',
      AGENTS_DOC,
      LLMS_FILE,
      'docs/reference/setup-and-integrations.md',
      ...[...reportedNames().keys()].map((dir) => `mcp-servers/${dir}/README.md`),
    ];
    const pattern = /~\/\.claude\/settings|\.claude\/settings[\w.]*\.json/;
    expect(files.filter((file) => pattern.test(read(file)))).toEqual([]);
    expect(fs.existsSync(path.join(ROOT, '.claude', 'settings.example.json'))).toBe(false);
  });

  it("keeps the README's Claude Code block equal to .mcp.json.example", () => {
    const first = codeBlocks('README', section(read('README.md'), 'For AI agents')).find(
      (block) => block.lang === 'json'
    );
    expect(first).toBeDefined();
    expect(JSON.parse(first?.body ?? 'null')).toEqual(JSON.parse(read('.mcp.json.example')));
  });

  it('states the opt-in and the lock as the YNAB server reads them', () => {
    const texts = new Map([...agentDocs(), [LLMS_FILE, read(LLMS_FILE)]]);
    for (const [where, text] of texts) {
      const allow = envValues(ALLOW_WRITES_ENV, text);
      // Each document says how writes are turned on at least once, in the form the server reads.
      expect([where, allow.length > 0]).toEqual([where, true]);
      const wrongAllow = allow.filter(
        (value) => writeModeFromEnv({ [ALLOW_WRITES_ENV]: value }) !== 'on'
      );
      expect([where, wrongAllow]).toEqual([where, []]);
      const wrongLock = envValues(READ_ONLY_ENV, text).filter(
        (value) =>
          writeModeFromEnv({ [ALLOW_WRITES_ENV]: '1', [READ_ONLY_ENV]: value }) !== 'locked'
      );
      expect([where, wrongLock]).toEqual([where, []]);
    }
  });

  it('reads the values the way a document can write them', () => {
    // The pattern itself, so a loosened one fails here even while the documents pass.
    for (const name of [READ_ONLY_ENV, ALLOW_WRITES_ENV]) {
      expect(envValues(name, `\`${name}=1\``)).toEqual(['1']);
      expect(envValues(name, `"${name}": "true"`)).toEqual(['true']);
      expect(envValues(name, `${name} = "yes"`)).toEqual(['yes']);
      expect(envValues(name, `-e ${name}=0 --`)).toEqual(['0']);
      expect(envValues(name, `\`${name}\` set to exactly \`1\``)).toEqual([]);
    }
  });

  it('refuses TOML it does not parse, and snippets that point elsewhere', () => {
    expect(() => parseTomlSubset('[a]\nx = 1')).toThrow(/unsupported line/);
    expect(() => parseTomlSubset('[a]\nx = "1"\nx = "2"')).toThrow(/set twice/);
    expect(parseTomlSubset('[s.a]\nargs = ["p", "q"]\n\n[s.a.env]\nK = "v"')).toEqual({
      s: { a: { args: ['p', 'q'], env: { K: 'v' } } },
    });
    const entry = (key: string, arg: string): ServerEntry => ({
      where: 'x',
      key,
      command: 'node',
      args: [arg],
      env: {},
    });
    expect(entryProblem(entry('review', 'mcp-servers/review/dist/index.js'))).toBeNull();
    expect(entryProblem(entry('review', 'mcp-servers/review/src/index.ts'))).toMatch(/is not/);
    expect(entryProblem(entry('ynab', 'mcp-servers/review/dist/index.js'))).toMatch(/runs review/);
    expect(entryProblem(entry('nope', 'mcp-servers/nope/dist/index.js'))).toMatch(/no workspace/);
  });
});

describe('the walkthrough (docs/agents.md)', () => {
  /** Backticked tool-shaped names in the agent documents and llms.txt. */
  function toolMentions(): string[] {
    const text = [...agentDocs().values(), read(LLMS_FILE)].join('\n');
    const pattern = /`((?:review|ynab|israeli_banks)_[a-z_]+)`/g;
    return [...new Set([...text.matchAll(pattern)].flatMap((match) => match[1] ?? []))];
  }

  it('names only tools the servers have, and every review tool', () => {
    const known = new Set([
      ...REVIEW_TOOLS.map((tool) => tool.name),
      ...YNAB_TOOLS.map((tool) => tool.name),
      ...bankToolNames(),
    ]);
    expect(bankToolNames()).toHaveLength(2);
    expect(toolMentions().filter((name) => !known.has(name))).toEqual([]);
    const walkthrough = section(read(AGENTS_DOC), 'Walkthrough: the demo and the review agent');
    const named = REVIEW_TOOLS.map((tool) => tool.name).filter((name) =>
      walkthrough.includes(`\`${name}\``)
    );
    expect(named).toEqual(REVIEW_TOOLS.map((tool) => tool.name));
  });

  it('shows a review_propose call whose keys the tool takes', () => {
    const propose = REVIEW_TOOLS.find((tool) => tool.name === 'review_propose');
    const properties = propose?.inputSchema.properties ?? {};
    const proposalsSchema = properties.proposals;
    const items = isRecord(proposalsSchema) ? proposalsSchema.items : undefined;
    const itemProps = isRecord(items) && isRecord(items.properties) ? items.properties : {};
    const itemRequired: unknown[] =
      isRecord(items) && Array.isArray(items.required) ? items.required : [];
    const calls = codeBlocks(AGENTS_DOC, read(AGENTS_DOC))
      .filter((block) => block.lang === 'json')
      .map((block) => JSON.parse(block.body) as unknown)
      .filter((data): data is Record<string, unknown> => isRecord(data) && 'proposals' in data);
    expect(calls).toHaveLength(1);
    const problems = calls.flatMap((call) => {
      const proposals: unknown[] = Array.isArray(call.proposals) ? call.proposals : [];
      return [
        ...Object.keys(call)
          .filter((key) => !(key in properties))
          .map((key) => `call: ${key}`),
        ...(proposals.length === 0 ? ['no proposals'] : []),
        ...proposals.flatMap((proposal) => {
          if (!isRecord(proposal)) return ['a proposal that is not an object'];
          return [
            ...Object.keys(proposal)
              .filter((key) => !(key in itemProps))
              .map((key) => `proposal: ${key}`),
            ...itemRequired
              .filter((key): key is string => typeof key === 'string' && !(key in proposal))
              .map((key) => `proposal lacks ${key}`),
          ];
        }),
      ];
    });
    expect(problems).toEqual([]);
  });

  it('shows only demo flags the launcher takes', () => {
    const text = [...agentDocs().values(), read(LLMS_FILE)].join('\n');
    const commands = [...text.matchAll(/npm run demo -- ([^`\n]+)/g)].map((m) => m[1] ?? '');
    expect(commands.length).toBeGreaterThanOrEqual(3);
    const refused = commands.filter(
      (flags) => parseDemoArgs(flags.trim().split(/\s+/)).kind !== 'run'
    );
    expect(refused).toEqual([]);
  });

  it("names the demo's port and the app's, and no other local port", () => {
    const doc = read(AGENTS_DOC);
    expect(doc).toContain(`port ${DEFAULT_DEMO_PORT}`);
    expect(read(LLMS_FILE)).toContain(`http://localhost:${DEFAULT_DEMO_PORT}`);
    const ports = [...doc.matchAll(/http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/g)].map((match) =>
      Number(match[1])
    );
    expect(ports).toContain(DEFAULT_DEMO_PORT);
    expect(ports.filter((port) => port !== DEFAULT_DEMO_PORT && port !== APP_PORT)).toEqual([]);
  });
});

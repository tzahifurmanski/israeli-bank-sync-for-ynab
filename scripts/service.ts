/**
 * scripts/service.ts — `npm run service -- install | uninstall | status`: start the app at login
 * on macOS (DECISIONS #182). A thin shell over `src/launcher/service-command.ts`.
 */
import { spawnSync } from 'child_process';
import { homedir } from 'os';
import { dirname, resolve } from 'path';
import { createInterface } from 'readline/promises';
import { fileURLToPath } from 'url';
import { classifyPort } from '../src/launcher/probe.js';
import { ALREADY_RUNNING_PROBE_MS, probeStatus } from '../src/launcher/running-app.js';
import { parseServiceArgs, SERVICE_USAGE } from '../src/launcher/service.js';
import { runService } from '../src/launcher/service-command.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Yes only when a person at a terminal types it. */
async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.log('[service] not a terminal, so there is nobody to ask.');
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await prompt.question(`${question} [y/N] `)).trim());
  } finally {
    prompt.close();
  }
}

async function main(): Promise<number> {
  const parsed = parseServiceArgs(process.argv.slice(2));
  if (parsed.kind === 'help') {
    console.log(SERVICE_USAGE);
    return 0;
  }
  if (parsed.kind === 'error') {
    console.error(`${parsed.message}\n`);
    console.error(SERVICE_USAGE);
    return 1;
  }
  return runService(parsed.action, {
    rootDir: ROOT_DIR,
    homeDir: homedir(),
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    env: process.env,
    out: (line) => console.log(line),
    confirm,
    launchctl: (args) =>
      spawnSync('launchctl', args, { stdio: 'ignore', timeout: 30_000 }).status ?? 1,
    appAnswers: async (port) =>
      classifyPort(await probeStatus(port, ALREADY_RUNNING_PROBE_MS)).kind === 'this-app',
  });
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error('[service] fatal error:', error);
    process.exitCode = 1;
  }
);

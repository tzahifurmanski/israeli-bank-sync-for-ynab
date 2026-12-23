/**
 * scripts/migrate-credentials-to-note.ts — one-time migration: today's per-item
 * 1Password credentials (config/accounts.json mappings) + the YNAB API token →
 * a single consolidated 1Password secure note.
 *
 * All the orchestration (planning → op preflight → note-exists check → field
 * reads → assemble → write → round-trip verify) lives in the tested
 * `src/credentials/migrate-cli.ts`'s `runMigration` — this script is a thin
 * shell around it: fs read for the config file, `op`-shelling implementations
 * of each side effect, and turning a `MigrationOutcome` into a process exit
 * code. See migrate-cli.ts's doc comment for why runMigration is synchronous.
 *
 * Usage (requires 1Password `op` unlocked):
 *   npx tsx scripts/migrate-credentials-to-note.ts [--force]
 *
 * NEVER prints secret values — only item/field names and found/missing
 * status (see src/credentials/migrate-core.ts's report types for why that's
 * provably true, not just a convention).
 */
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import {
  parseMigrationArgs,
  runMigration,
  type MigrationDeps,
} from '../src/credentials/migrate-cli.js';
import { noteExists, writeNote, readNoteRaw } from '../src/credentials/op-note.js';
import { resolveNoteLocation, parseOpRef } from '../src/credentials/op-location.js';
import { readOpField } from '../src/credentials/op-read.js';
import { defaultExec, execMessageOnly } from '../src/credentials/op-exec.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = resolve(__dirname, '..', 'config');

const USAGE = `Usage: npx tsx scripts/migrate-credentials-to-note.ts [--force]

One-time migration: reads each bank/card's per-item 1Password credentials
(from config/accounts.json) plus the YNAB API token, and writes them into a
single consolidated 1Password secure note (see src/credentials/op-note.ts).

  --force   Overwrite the note if it already exists (default: abort with an
            error telling you to pass --force).
  --help    Show this help text and exit.

Note: YNAB_SYNC_OP_VAULT (if set) applies to BOTH the destination note and
the per-item source credentials being read — they must live in the same
1Password vault.

YNAB_TOKEN_REF (if set) selects where the YNAB API token is read from
(default op://<vault>/ynab_api_token/password — in the default vault, the
same ref the scripts' YNAB client reads, src/ynab/ynab-client.ts).
`;

function readConfigFile(): string | null {
  try {
    return readFileSync(resolve(CONFIG_DIR, 'accounts.json'), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error; // it is there: "not found" would send the person looking for the wrong thing
  }
}

/**
 * `op read op://<vault>/<itemName>/<field>` via the shared argv-only reader
 * (`src/credentials/op-read.ts`) — vault/item/field names are validated
 * before ever reaching `op`, and no shell string is built.
 */
function readField(vault: string, itemName: string, field: string): string | null {
  try {
    return readOpField({ vault, item: itemName, field });
  } catch {
    // silent-ok: the caller lists the fields it could not read.
    return null;
  }
}

function opUnlocked(): boolean {
  try {
    // The shared argv-only `op` runner (src/credentials/op-exec.ts) — no secret on argv.
    execMessageOnly(defaultExec, ['whoami']);
    return true;
  } catch {
    // silent-ok: the caller says that 1Password is locked, and stops.
    return false;
  }
}

const deps: MigrationDeps = {
  readConfigFile,
  readField,
  opUnlocked,
  noteExists,
  writeNote,
  readNoteRaw,
  nowIso: () => new Date().toISOString(),
  log: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

function main(): void {
  const parsed = parseMigrationArgs(process.argv.slice(2));

  if (parsed.kind === 'help') {
    console.log(USAGE);
    return;
  }
  if (parsed.kind === 'error') {
    console.error(`Unrecognized argument(s): ${parsed.unrecognized.join(' ')}\n`);
    console.error(USAGE);
    process.exit(1);
  }

  const loc = resolveNoteLocation();
  const tokenRef = process.env.YNAB_TOKEN_REF;
  const outcome = runMigration(
    parsed.force,
    loc,
    deps,
    tokenRef ? { ynabTokenRef: parseOpRef(tokenRef) } : {}
  );
  if (!outcome.ok) process.exit(1);
}

try {
  main();
} catch (error) {
  console.error('✗ Migration failed:', error instanceof Error ? error.message : String(error));
  process.exit(1);
}

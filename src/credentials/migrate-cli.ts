/**
 * migrate-cli.ts — extracted, unit-testable orchestration behind the one-time
 * migration script (`scripts/migrate-credentials-to-note.ts`).
 *
 * `src/credentials/migrate-core.ts` already holds the PURE planning/assembly/
 * report/round-trip logic; this module is the layer above it — argv parsing
 * (`parseMigrationArgs`) and the orchestrator (`runMigration`) that used to be
 * the script's `main()` body. It never re-implements planning/assembly/
 * verification — it calls into migrate-core for all of that and only adds the
 * sequencing, the process.exit(1)-shaped decision points (as a returned
 * `MigrationOutcome` instead), and the operator-facing message text.
 *
 * Every actual side effect — reading `config/accounts.json`, shelling out to
 * `op`, writing/reading the note — is INJECTED via `MigrationDeps`. That
 * keeps this module free of `child_process`/`fs` imports (Jest-testable with
 * hand-rolled fakes, no `op` calls, ever) and mirrors the split already used
 * for the real bank-sync worker (`sync-cli-core.ts`'s `runSyncJob` /
 * `scripts/sync-cli.ts`). The script builds the real fs/`op`-shelling
 * `MigrationDeps` and is now a thin shell around `runMigration`.
 *
 * `runMigration` is fully SYNCHRONOUS — like the original script's `main()`,
 * nothing in this flow is genuinely async (every `op`/fs call the real deps
 * make is a blocking `execFileSync`/`readFileSync`).
 *
 * Security property preserved structurally, not just by convention: output
 * only ever flows through `formatMigrationReport`/`verifyRoundTrip`'s
 * value-free result types (see their doc comments in `migrate-core.ts`) plus
 * fixed strings and NAMES (item/field/vault) — never a raw credential value.
 */

import {
  planCredentialReads,
  assembleBundle,
  formatMigrationReport,
  verifyRoundTrip,
  carryOverPreviousFields,
  previousBankEntries,
  type CredentialFieldReading,
} from './migrate-core.js';
import { parseCredentialBundle } from './credential-store.js';
import {
  legacyNewNoteTitle,
  previousNoteTitle,
  type NoteLocation,
  type OpFieldRef,
} from './op-location.js';
import type { NoteExistsResult } from './op-note.js';
import type { CredentialBundle } from './types.js';

// ---------------------------------------------------------------------------
// Argv parsing
// ---------------------------------------------------------------------------

export type MigrationArgs =
  { kind: 'help' } | { kind: 'error'; unrecognized: string[] } | { kind: 'run'; force: boolean };

/**
 * Parse `process.argv.slice(2)`. Mirrors the script's original inline
 * parsing exactly: `--help`/`-h` short-circuits to `help` REGARDLESS of any
 * other flag present (checked first, before `--force`/unrecognized are even
 * computed); otherwise `--force` sets `force: true` and every OTHER argument
 * is collected as `unrecognized` (an unrecognized flag alongside `--force`
 * still yields `error`, naming only the unrecognized ones).
 */
export function parseMigrationArgs(argv: string[]): MigrationArgs {
  if (argv.includes('--help') || argv.includes('-h')) {
    return { kind: 'help' };
  }
  const force = argv.includes('--force');
  const unrecognized = argv.filter((a) => a !== '--force');
  if (unrecognized.length > 0) {
    return { kind: 'error', unrecognized };
  }
  return { kind: 'run', force };
}

// ---------------------------------------------------------------------------
// Injected side effects
// ---------------------------------------------------------------------------

/** `config/accounts.json`'s shape, as far as this module cares. */
export interface RawMapping {
  provider: string;
  itemName?: string;
}

/**
 * Every side effect `runMigration` needs. The real script binds these to fs
 * reads / `op` shell-outs (`op read`, `op whoami`, `noteExists`/`writeNote`/
 * `readNoteRaw` from `op-note.ts`) and `console.log`/`warn`/`error`; tests
 * bind hand-rolled recording fakes.
 */
export interface MigrationDeps {
  /** Read `config/accounts.json`'s raw text. `null` = file missing; any other failure throws. */
  readConfigFile(): string | null;
  /** `op read "op://<vault>/<itemName>/<field>"`, trimmed. `null` = failed or missing. */
  readField(vault: string, itemName: string, field: string): string | null;
  /** `op whoami` preflight. `true` = signed in / unlocked. */
  opUnlocked(): boolean;
  /** Matches `op-note.ts`'s `noteExists` signature exactly (real deps pass that function straight through). */
  noteExists(loc: NoteLocation): NoteExistsResult;
  /** Matches `op-note.ts`'s `writeNote` signature exactly. */
  writeNote(bundle: CredentialBundle, loc: NoteLocation): void;
  /** Matches `op-note.ts`'s `readNoteRaw` signature exactly — the post-write round-trip read. */
  readNoteRaw(loc: NoteLocation): string;
  /** Current time as an ISO string, fed to `assembleBundle`. Injected so tests get a fixed timestamp. */
  nowIso(): string;
  log(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

// ---------------------------------------------------------------------------
// runMigration — the script's former main() body
// ---------------------------------------------------------------------------

export type MigrationOutcome =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'no-config'
        | 'bad-config-json'
        | 'no-migratable'
        | 'op-locked'
        | 'note-exists'
        | 'interrupted-save'
        | 'bundle-missing-fields'
        | 'bundle-conflict'
        | 'readback-failed'
        | 'roundtrip-mismatch';
    };

export interface RunMigrationOptions {
  /**
   * Where to read the YNAB API token from. Defaults to
   * `{ vault, item: 'ynab_api_token', field: 'password' }` (the vault is
   * `loc.vault` — the same vault the destination note lives in), matching
   * the pre-existing hardcoded behavior. Set this (from `YNAB_TOKEN_REF`,
   * parsed via `parseOpRef` in `op-location.ts`) when the token has been
   * moved to a different 1Password location — the same ref the YNAB MCP
   * server honours.
   */
  ynabTokenRef?: OpFieldRef;
}

/**
 * The bank items of the note `--force` is about to replace, or null after a fixed-text warning
 * when it cannot be read or holds no `banks` object. Not a reason to stop: replacing a broken
 * note is what `--force` is for. The warning never includes the `op` error, which could quote
 * note content.
 */
function readPreviousBanks(
  deps: MigrationDeps,
  loc: NoteLocation
): CredentialBundle['banks'] | null {
  let banks: CredentialBundle['banks'] | null = null;
  try {
    banks = previousBankEntries(deps.readNoteRaw(loc));
  } catch {
    // silent-ok: reported below with the unparseable case.
  }
  if (!banks) {
    deps.warn(
      '⚠ could not read the existing note, so what only it held (the OneZero phone and the ' +
        'token a Refresh token saved) is not kept; OneZero may need a Refresh token once more.'
    );
  }
  return banks;
}

/**
 * Orchestrate the one-time migration: load `config/accounts.json` → plan the
 * reads (`planCredentialReads`) → preflight `op` → check for an existing note
 * → read every planned field plus the YNAB token → assemble the bundle
 * (`assembleBundle`) → under `--force`, keep the fields only the replaced note holds
 * (`carryOverPreviousFields`) → write it → read it back and verify the round-trip
 * (`verifyRoundTrip`).
 *
 * Every check is in the SAME ORDER as the original script's `main()`, and
 * each of its eight `process.exit(1)` sites becomes one `MigrationOutcome`
 * failure reason here instead — checked BEFORE any `op` call that a later
 * step would otherwise waste (missing/invalid config, no migratable
 * mappings, and a locked `op` all short-circuit with zero credential reads;
 * an existing note without `--force` is checked before the ~20-call read
 * loop, not after).
 *
 * Two failure modes are deliberately NOT among `MigrationOutcome`'s named
 * reasons, exactly as in the original script: `noteExists`/`writeNote`
 * throwing is never caught here — it propagates out of `runMigration` for
 * the script's own top-level catch-all to report (there was no per-call
 * try/catch around either call in the original `main()`, only the whole-
 * script wrapper at the bottom).
 */
export function runMigration(
  force: boolean,
  loc: NoteLocation,
  deps: MigrationDeps,
  opts: RunMigrationOptions = {}
): MigrationOutcome {
  const { vault, item } = loc;
  deps.log(`1Password vault: ${vault}   Note item: ${item}\n`);

  const raw = deps.readConfigFile();
  if (raw === null) {
    deps.error(
      '✗ config/accounts.json not found. Copy config/accounts.example.json to ' +
        'config/accounts.json with your real account mappings, then re-run this script.'
    );
    return { ok: false, reason: 'no-config' };
  }

  let mappings: RawMapping[];
  try {
    const parsed = JSON.parse(raw) as { mappings?: RawMapping[] };
    mappings = parsed.mappings ?? [];
  } catch {
    deps.error(
      '✗ config/accounts.json has a syntax error (invalid JSON) — fix it and re-run this script.'
    );
    return { ok: false, reason: 'bad-config-json' };
  }

  const { reads, skipped } = planCredentialReads(mappings);

  if (skipped.length > 0) {
    deps.warn(`⚠️  Skipped ${skipped.length} mapping(s) with an unrecognized provider:`);
    for (const s of skipped) {
      deps.warn(`   - "${s.itemName}" (provider "${s.provider}"): ${s.reason}`);
    }
    deps.warn('');
  }

  // Fail before touching `op` at all — an empty plan means every mapping was either absent
  // or skipped, so `op` calls that follow (preflight, exists-check, reads) would just spend
  // time and API calls confirming a foregone conclusion.
  if (reads.length === 0) {
    deps.error(
      '✗ No migratable accounts found — config/accounts.json has no "mappings" entries with a ' +
        'recognized provider. Check that the file has a "mappings" array and that each entry\'s ' +
        '"provider" matches a supported provider (see mcp-servers/israeli-banks/src/types.ts).'
    );
    return { ok: false, reason: 'no-migratable' };
  }

  // Preflight: distinguish "op is locked/not signed in" (one cheap, clear check) from the
  // per-field read failures below, which readField reports as generic missing fields.
  // Without this, a locked vault looks identical to "you never set up these credentials".
  if (!deps.opUnlocked()) {
    deps.error(
      '✗ 1Password CLI is locked or not signed in — run `op signin` (or unlock the app) and re-run.'
    );
    return { ok: false, reason: 'op-locked' };
  }

  // Hoisted above the ~20-call read loop: noteExists is one cheap call, so a forgotten
  // --force fails fast instead of after reading every field twice over.
  const existing = deps.noteExists(loc);
  if (existing.exists && !force) {
    deps.error(
      `✗ A "${item}" note already exists in vault "${vault}". Re-run with --force to replace it.`
    );
    return { ok: false, reason: 'note-exists' };
  }
  // No note, but the copy an interrupted save left (DECISIONS #130): it may hold fields only the
  // note has (the OneZero phone and idToken), and writing now would replace it without reading
  // them. Putting it back first lets --force keep them.
  if (!existing.exists) {
    for (const title of [previousNoteTitle(item), legacyNewNoteTitle(item)]) {
      if (
        deps.noteExists({ vault, item: title, ref: `op://${vault}/${title}/credentials` }).exists
      ) {
        deps.error(
          `✗ No "${item}" note, but "${title}" is in vault "${vault}": an earlier save was ` +
            `interrupted. Rename "${title}" to "${item}" in 1Password, then re-run with --force ` +
            `(it keeps the fields only that note holds).`
        );
        return { ok: false, reason: 'interrupted-save' };
      }
    }
  } else {
    // A note AND a `<item>-new` from the write order before DECISIONS #130: that copy may be the
    // NEWER one, so --force does not replace both unread (the write would refuse too, after
    // every field had been read).
    const legacy = legacyNewNoteTitle(item);
    if (
      deps.noteExists({ vault, item: legacy, ref: `op://${vault}/${legacy}/credentials` }).exists
    ) {
      deps.error(
        `✗ "${legacy}" is beside "${item}" in vault "${vault}": a save by an older version of ` +
          `the app was interrupted, and "${legacy}" may hold newer credentials. In 1Password, ` +
          `keep the newer one as "${item}" and delete the other (a deleted item stays in ` +
          `Recently Deleted for 30 days), then re-run.`
      );
      return { ok: false, reason: 'interrupted-save' };
    }
  }

  deps.log(`Reading ${reads.length} 1Password item(s)...`);
  const readings: CredentialFieldReading[] = [];
  for (const planItem of reads) {
    for (const field of planItem.fields) {
      const value = deps.readField(vault, planItem.itemName, field);
      readings.push({ provider: planItem.provider, itemName: planItem.itemName, field, value });
    }
  }

  const tokenRef = opts.ynabTokenRef ?? { vault, item: 'ynab_api_token', field: 'password' };
  const ynabToken = deps.readField(tokenRef.vault, tokenRef.item, tokenRef.field);

  const { bundle, report } = assembleBundle(readings, ynabToken, deps.nowIso());
  deps.log('\n' + formatMigrationReport(report) + '\n');

  if (!bundle) {
    if (report.conflicts.length > 0) {
      deps.error(
        `✗ Bundle not assembled — ${report.conflicts.length} 1Password item name(s) are ` +
          'claimed by more than one provider (see CONFLICT lines above); give each provider ' +
          'its own item and re-run.'
      );
      return { ok: false, reason: 'bundle-conflict' };
    }
    deps.error(
      '✗ Bundle not assembled — fix the missing fields in 1Password (see report above) and re-run.'
    );
    return { ok: false, reason: 'bundle-missing-fields' };
  }

  // Keep the fields the app wrote into the note (the OneZero phone): see carryOverPreviousFields.
  const previousBanks = existing.exists ? readPreviousBanks(deps, loc) : null;
  const { bundle: toWrite, carried } = previousBanks
    ? carryOverPreviousFields(bundle, previousBanks)
    : { bundle, carried: [] };
  for (const { itemName, field } of carried) {
    // Quoted: the field name comes from the old note, which may have been edited by hand.
    deps.log(`Kept ${JSON.stringify(field)} on ${itemName} from the existing note`);
  }

  deps.writeNote(toWrite, loc);
  deps.log(`Wrote credentials to op://${vault}/${item}/credentials`);

  deps.log('\nVerifying round-trip (reading the note back and comparing key sets)...');
  let reparsed: CredentialBundle;
  try {
    const rawReparsed = deps.readNoteRaw(loc);
    reparsed = parseCredentialBundle(rawReparsed);
  } catch (error) {
    deps.error('FAIL — could not read back and parse the note we just wrote.');
    deps.error(error instanceof Error ? error.message : String(error));
    deps.error('Inspect the note in 1Password.');
    return { ok: false, reason: 'readback-failed' };
  }

  const { ok, mismatches } = verifyRoundTrip(toWrite, reparsed);
  if (!ok) {
    deps.error('FAIL — the reparsed note does not match what we wrote:');
    for (const m of mismatches) {
      deps.error(`   - ${m}`);
    }
    deps.error('Inspect the note in 1Password.');
    return { ok: false, reason: 'roundtrip-mismatch' };
  }
  deps.log('PASS — round-trip verified (same bank items, same fields, YNAB token present).\n');

  deps.log('Migration complete.');
  deps.log(`  Note: op://${vault}/${item}/credentials`);
  deps.log('  But the app no longer reads this note. It reads each login from its own 1Password');
  deps.log('  item when it starts, so change a password there (README, "Where each login is").');

  return { ok: true };
}

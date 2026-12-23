/**
 * Pure planning/assembly logic for the one-time migration script that reads
 * today's per-field 1Password items (`config/accounts.json` mappings) and
 * writes them into the single consolidated credentials note.
 *
 * No `op` calls live here — the migration script (a later task) does the
 * actual reading and calls into this module with plain data. That keeps
 * this file free of I/O and Jest-testable without mocking `op`.
 */

import {
  CREDENTIAL_FIELDS,
  resolveCredentialItemName,
  type ProviderType,
} from '../../mcp-servers/israeli-banks/src/types.js';
import { isOneZeroIdToken, oneZeroIdTokenIssuedAt } from '../sync/onezero-otp.js';
import { isRecord } from './op-exec.js';
import type { BankCredentialEntry, CredentialBundle } from './types.js';

function isProviderType(value: string): value is ProviderType {
  return value in CREDENTIAL_FIELDS;
}

/** One planned 1Password read: an item + the fields to fetch for its provider. */
export interface CredentialReadPlanItem {
  provider: ProviderType;
  itemName: string;
  fields: string[];
}

/** A mapping entry the plan couldn't resolve (unknown provider). */
export interface SkippedMapping {
  itemName: string;
  provider: string;
  reason: string;
}

export interface CredentialReadPlan {
  reads: CredentialReadPlanItem[];
  skipped: SkippedMapping[];
}

/**
 * Turn `config/accounts.json`-shaped mappings into a deduped list of
 * 1Password reads (unique by (provider, resolved item name) pair — the same
 * item can legitimately appear for one provider's multiple `ynabAccountId`
 * mappings, e.g. a checking account and its linked transfer target).
 *
 * A mapping whose `provider` isn't a known `CREDENTIAL_FIELDS` key is never
 * thrown for — a migration tool must survive a stale/typo'd config and
 * report the problem instead of crashing — it goes into `skipped` with a
 * reason instead.
 */
export function planCredentialReads(
  mappings: Array<{ provider: string; itemName?: string }>
): CredentialReadPlan {
  const reads = new Map<string, CredentialReadPlanItem>();
  const skipped: SkippedMapping[] = [];

  for (const mapping of mappings) {
    if (!isProviderType(mapping.provider)) {
      skipped.push({
        itemName: mapping.itemName ?? mapping.provider,
        provider: mapping.provider,
        reason: `unknown provider "${mapping.provider}" (not in CREDENTIAL_FIELDS)`,
      });
      continue;
    }

    const itemName = resolveCredentialItemName(mapping.provider, mapping.itemName);
    const key = `${mapping.provider}::${itemName}`;
    if (!reads.has(key)) {
      reads.set(key, {
        provider: mapping.provider,
        itemName,
        // Copy, not the live registry array: `CREDENTIAL_FIELDS[provider]` is a single shared
        // array reused across every plan — returning it by reference would let a caller mutating
        // one plan's `fields` corrupt every other (and future) plan for that provider.
        fields: [...CREDENTIAL_FIELDS[mapping.provider]],
      });
    }
  }

  return { reads: Array.from(reads.values()), skipped };
}

/** One field read result the migration script attempted. `value: null` means the read failed. */
export interface CredentialFieldReading {
  provider: ProviderType;
  itemName: string;
  field: string;
  value: string | null;
}

export interface MigrationReportField {
  field: string;
  found: boolean;
}

export interface MigrationReportItem {
  itemName: string;
  provider: ProviderType;
  fields: MigrationReportField[];
}

/**
 * An item name claimed by more than one provider — the bundle is keyed by
 * item name, so this can't be represented; give each provider its own
 * 1Password item. `providers` lists them in first-seen order.
 */
export interface CredentialConflict {
  itemName: string;
  providers: ProviderType[];
}

/**
 * Per-item/field found-or-missing status, plus the YNAB token's status.
 * NEVER carries values — only names and booleans — so it's always safe to
 * print (see `formatMigrationReport`) or log in full.
 */
export interface MigrationReport {
  items: MigrationReportItem[];
  ynabTokenFound: boolean;
  bundleAssembled: boolean;
  conflicts: CredentialConflict[];
}

/**
 * Assemble a `CredentialBundle` from the migration script's readings.
 *
 * Groups `readings` by `itemName` (one reading per (itemName, field) the
 * script attempted — the caller is expected to include one reading, with
 * `value: null` on failure, for every field `planCredentialReads` planned,
 * but a required field the caller never attempted to read AT ALL is still
 * caught: for every item that has at least one reading, its provider's full
 * `CREDENTIAL_FIELDS` list is cross-checked against the readings actually
 * present, so a field with no reading whatsoever is reported `missing` —
 * same as a null-valued reading — rather than silently absent from the
 * report and the bundle assembling anyway).
 *
 * The bundle is `null` if ANY required field is missing/null/empty, or the
 * `ynabToken` argument is `null`/empty, or an item name is claimed by more
 * than one provider (see `conflicts`) — a partially-populated (or silently
 * merged) note is worse than a clear failure that tells the operator
 * exactly what's missing or colliding.
 *
 * The report NEVER contains values — only item/field/provider names and
 * found/missing booleans.
 */
export function assembleBundle(
  readings: CredentialFieldReading[],
  ynabToken: string | null,
  nowIso: string
): { bundle: CredentialBundle | null; report: MigrationReport } {
  const byItem = new Map<
    string,
    { providers: ProviderType[]; fields: Map<string, string | null> }
  >();

  for (const reading of readings) {
    let entry = byItem.get(reading.itemName);
    if (!entry) {
      entry = { providers: [reading.provider], fields: new Map() };
      byItem.set(reading.itemName, entry);
    } else if (!entry.providers.includes(reading.provider)) {
      entry.providers.push(reading.provider);
    }
    entry.fields.set(reading.field, reading.value);
  }

  const conflicts: CredentialConflict[] = [];
  for (const [itemName, entry] of byItem) {
    if (entry.providers.length > 1) {
      conflicts.push({ itemName, providers: entry.providers });
    }
  }

  const items: MigrationReportItem[] = [];
  let allFieldsFound = true;

  for (const [itemName, entry] of byItem) {
    // Union of this provider's REQUIRED fields (from CREDENTIAL_FIELDS) with whatever fields
    // the caller actually attempted (`entry.fields`'s keys) — a required field the caller never
    // attempted to read at all (absent from `readings` entirely) would otherwise be invisible
    // here and the bundle would assemble anyway. Required fields first (provider order), then
    // any extra attempted fields the provider doesn't require.
    // first-seen provider wins for the report/bundle; >1 entries = conflict
    const primaryProvider = entry.providers[0]!;
    const fieldNames = new Set<string>(CREDENTIAL_FIELDS[primaryProvider]);
    for (const field of entry.fields.keys()) {
      fieldNames.add(field);
    }
    const fields: MigrationReportField[] = Array.from(fieldNames).map((field) => {
      const value = entry.fields.get(field);
      return { field, found: typeof value === 'string' && value.length > 0 };
    });
    if (fields.some((f) => !f.found)) {
      allFieldsFound = false;
    }
    items.push({ itemName, provider: primaryProvider, fields });
  }

  const ynabTokenFound = typeof ynabToken === 'string' && ynabToken.length > 0;
  const bundleAssembled = allFieldsFound && ynabTokenFound && conflicts.length === 0;

  let bundle: CredentialBundle | null = null;
  if (bundleAssembled) {
    const banks: Record<string, BankCredentialEntry> = {};
    for (const [itemName, entry] of byItem) {
      const fields: Record<string, string> = {};
      for (const [field, value] of entry.fields) {
        // Safe: bundleAssembled === true guarantees every value here is a non-empty string.
        fields[field] = value as string;
      }
      // first-seen provider wins for the report/bundle; >1 entries = conflict
      banks[itemName] = { provider: entry.providers[0]!, fields };
    }
    bundle = {
      schemaVersion: 1,
      updatedAt: nowIso,
      // bundleAssembled implies ynabTokenFound, and TS's control-flow analysis of the
      // aliased `typeof ynabToken === 'string' && ynabToken.length > 0` condition already
      // narrows ynabToken to `string` here — no cast needed.
      ynab: { accessToken: ynabToken },
      banks,
    };
  }

  return { bundle, report: { items, ynabTokenFound, bundleAssembled, conflicts } };
}

/**
 * Render a `MigrationReport` as a plain-text table (item | provider |
 * fields OK/missing). Only ever prints `found`/`OK`/`MISSING` statuses and
 * names sourced from the report — provably never a secret value, since
 * `MigrationReport` has no field capable of holding one.
 */
export function formatMigrationReport(report: MigrationReport): string {
  const lines: string[] = [];
  lines.push('item | provider | fields');
  lines.push('-----|----------|-------');

  const conflictsByItem = new Map(report.conflicts.map((c) => [c.itemName, c]));

  for (const item of report.items) {
    const conflict = conflictsByItem.get(item.itemName);
    if (conflict) {
      // A conflicted item's per-field values are last-write-wins across DIFFERENT providers —
      // showing them as an OK/MISSING breakdown would conflate two providers' data under one
      // row as though it meant something. Point at the CONFLICT line instead.
      lines.push(`${item.itemName} | ${conflict.providers.join(', ')} | CONFLICT (see below)`);
      continue;
    }
    const fieldsStr = item.fields.map((f) => `${f.field}:${f.found ? 'OK' : 'MISSING'}`).join(', ');
    lines.push(`${item.itemName} | ${item.provider} | ${fieldsStr}`);
  }

  lines.push(`ynab | ynab | accessToken:${report.ynabTokenFound ? 'OK' : 'MISSING'}`);

  for (const conflict of report.conflicts) {
    lines.push(
      `CONFLICT: item "${conflict.itemName}" is claimed by providers ${conflict.providers.join(', ')} — give each provider its own 1Password item`
    );
  }

  lines.push('');
  if (report.bundleAssembled) {
    lines.push('Bundle assembled successfully.');
  } else if (report.conflicts.length > 0) {
    lines.push(
      'Bundle NOT assembled — one or more item names are claimed by more than one provider (see CONFLICT lines above).'
    );
  } else {
    lines.push('Bundle NOT assembled — one or more required fields are missing (see above).');
  }

  return lines.join('\n');
}

/** Result of {@link verifyRoundTrip}: `mismatches` names keys only, never a value. */
export interface RoundTripResult {
  ok: boolean;
  mismatches: string[];
}

/**
 * Verify that reparsing the note we just wrote (`readNoteRaw()` →
 * `parseCredentialBundle`) reproduces the same CONTENT as the bundle we
 * assembled and wrote — same bank item names, same `provider` per item, same
 * field names per item, the SAME VALUE per field, and a matching
 * `ynab.accessToken`.
 *
 * This is a value-AWARE comparison, but it never LEAKS a value: a mismatch
 * is reported as `banks["X"].fields["y"]: value differs` (name only, no
 * value on either side), same for `ynab.accessToken` and each item's
 * `provider` — so `mismatches` is always safe to print or log in full, same
 * guarantee as `MigrationReport`/`formatMigrationReport` above.
 *
 * Order-independent (bundles are plain JSON objects, not ordered lists) and
 * two-directional per item: an item/field missing from `reparsed` OR an
 * extra one present in `reparsed` but not `original` are both mismatches —
 * either would mean the note doesn't actually hold what we think it does.
 */
export function verifyRoundTrip(
  original: CredentialBundle,
  reparsed: CredentialBundle
): RoundTripResult {
  const mismatches: string[] = [];

  const originalItems = new Set(Object.keys(original.banks));
  const reparsedItems = new Set(Object.keys(reparsed.banks));

  for (const itemName of originalItems) {
    if (!reparsedItems.has(itemName)) {
      mismatches.push(`banks["${itemName}"]: missing from the reparsed note`);
      continue;
    }
    const originalEntry = original.banks[itemName]!;
    const reparsedEntry = reparsed.banks[itemName]!;

    if (originalEntry.provider !== reparsedEntry.provider) {
      mismatches.push(`banks["${itemName}"].provider: value differs`);
    }

    const originalFields = new Set(Object.keys(originalEntry.fields));
    const reparsedFields = new Set(Object.keys(reparsedEntry.fields));
    for (const field of originalFields) {
      if (!reparsedFields.has(field)) {
        mismatches.push(`banks["${itemName}"].fields["${field}"]: missing from the reparsed note`);
      } else if (originalEntry.fields[field] !== reparsedEntry.fields[field]) {
        mismatches.push(`banks["${itemName}"].fields["${field}"]: value differs`);
      }
    }
    for (const field of reparsedFields) {
      if (!originalFields.has(field)) {
        mismatches.push(
          `banks["${itemName}"].fields["${field}"]: present in the reparsed note but not in the original bundle`
        );
      }
    }
  }

  for (const itemName of reparsedItems) {
    if (!originalItems.has(itemName)) {
      mismatches.push(
        `banks["${itemName}"]: present in the reparsed note but not in the original bundle`
      );
    }
  }

  if (reparsed.ynab.accessToken.length === 0) {
    mismatches.push('ynab.accessToken: missing from the reparsed note');
  } else if (original.ynab.accessToken !== reparsed.ynab.accessToken) {
    mismatches.push('ynab.accessToken: value differs');
  }

  return { ok: mismatches.length === 0, mismatches };
}

/** The OneZero field holding the saved token (the web app's `ONEZERO_TOKEN_FIELD`). */
const ONEZERO_TOKEN_FIELD = 'otpLongTermToken';

/**
 * Whether the OneZero token in the note being replaced beats the one read from the per-item
 * entry. The in-app Refresh token saves its long-lived `idToken` to the note only, so the
 * per-item entry usually still holds an older, spent token, and taking it would cost a phone
 * call on the next sync. The note's token is kept when it is an `idToken` and the per-item one
 * is not an `idToken` issued later (as `scripts/onezero-get-token.ts` saves there). Anything
 * else goes to the per-item reading, as for every other field.
 */
function keepsPreviousOneZeroToken(freshToken: string | undefined, previousToken: string): boolean {
  if (freshToken === previousToken || !isOneZeroIdToken(previousToken)) return false;
  if (!isOneZeroIdToken(freshToken)) return true;
  const previousIssued = oneZeroIdTokenIssuedAt(previousToken);
  const freshIssued = oneZeroIdTokenIssuedAt(freshToken);
  return (
    previousIssued !== undefined && (freshIssued === undefined || previousIssued > freshIssued)
  );
}

/** One field {@link carryOverPreviousFields} kept: names only, never the value. */
export interface CarriedField {
  itemName: string;
  field: string;
}

/**
 * Copy into a freshly assembled bundle every field that the note a `--force` migration is about
 * to replace holds and the fresh readings lack.
 *
 * The per-item 1Password entries carry only each provider's `CREDENTIAL_FIELDS`, so whatever
 * else the note holds was written there by the app (today the OneZero `phone`, saved by the
 * token-refresh dialog after a verified code). Rebuilding the note without this dropped those
 * fields, and the dialog asked for the phone again (DECISIONS #89). Every field is kept, not a
 * list of known ones, so the next field the app writes cannot reintroduce that.
 *
 * Only an item present in both, under the same provider, gets anything; a fresh reading wins,
 * except over the OneZero token the app saved (see {@link keepsPreviousOneZeroToken}); a blank
 * previous value is skipped. Pure: neither input is mutated, and `carried` names keys only, so
 * it is safe to print.
 */
export function carryOverPreviousFields(
  fresh: CredentialBundle,
  previousBanks: CredentialBundle['banks']
): { bundle: CredentialBundle; carried: CarriedField[] } {
  const carried: CarriedField[] = [];
  const banks: CredentialBundle['banks'] = {};

  for (const [itemName, entry] of Object.entries(fresh.banks)) {
    const before = Object.hasOwn(previousBanks, itemName) ? previousBanks[itemName] : undefined;
    if (before?.provider !== entry.provider) {
      banks[itemName] = entry;
      continue;
    }
    const fields = { ...entry.fields };
    for (const [field, value] of Object.entries(before.fields)) {
      const keep = Object.hasOwn(fields, field)
        ? entry.provider === 'oneZero' &&
          field === ONEZERO_TOKEN_FIELD &&
          keepsPreviousOneZeroToken(fields[field], value)
        : value.trim() !== '';
      if (keep) {
        fields[field] = value;
        carried.push({ itemName, field });
      }
    }
    banks[itemName] = { provider: entry.provider, fields };
  }

  return { bundle: { ...fresh, banks }, carried };
}

/**
 * Read the bank items of a note being replaced, LENIENTLY: unlike `parseCredentialBundle`, a
 * missing required field, a wrong header or an unknown provider does not reject it, because
 * those are common reasons to run `--force` and must not cost the fields
 * {@link carryOverPreviousFields} keeps. A malformed item is skipped and a non-string field
 * value dropped. A `__proto__` key is skipped too: `JSON.parse` makes it an own key, and
 * assigning it into a plain object would swap that object's prototype and lose the entry.
 * Returns null when there is no `banks` object to read, and never throws, so no message can
 * quote the note's content.
 */
export function previousBankEntries(raw: string): CredentialBundle['banks'] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // silent-ok: the caller warns that the note could not be read.
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.banks)) return null;

  const banks: CredentialBundle['banks'] = {};
  for (const [itemName, entry] of Object.entries(parsed.banks)) {
    if (
      itemName === '__proto__' ||
      !isRecord(entry) ||
      typeof entry.provider !== 'string' ||
      !isRecord(entry.fields)
    ) {
      continue;
    }
    const fields: Record<string, string> = {};
    for (const [field, value] of Object.entries(entry.fields)) {
      if (field !== '__proto__' && typeof value === 'string') fields[field] = value;
    }
    // A provider this code does not know can never equal a fresh item's provider, so
    // carryOverPreviousFields ignores it; the cast only lets it ride along until then.
    banks[itemName] = { provider: entry.provider as BankCredentialEntry['provider'], fields };
  }
  return banks;
}

/**
 * Shared 1Password vault/item/ref resolution for the credentials note.
 *
 * `credential-store.ts` (read) and `op-note.ts` (write) both need the same
 * "explicit opts > env vars > hardcoded defaults" resolution for the vault
 * name, item name, and the `op://` ref for the note's `credentials` field —
 * this is the single place that logic lives so the three copies can't drift.
 */

import { assertSafeOpField, type OpFieldRef } from './op-read.js';
import { assertSafeOpName } from '../../mcp-servers/israeli-banks/src/op-name.js';

export type { OpFieldRef } from './op-read.js';

const DEFAULT_VAULT = 'YNAB-Automation';
const DEFAULT_ITEM = 'YNAB-Sync-Credentials';

export interface NoteLocationOptions {
  /** 1Password vault name. Default: env `YNAB_SYNC_OP_VAULT`, else `'YNAB-Automation'`. */
  vault?: string;
  /** 1Password item name. Default: env `YNAB_SYNC_OP_ITEM`, else `'YNAB-Sync-Credentials'`. */
  item?: string;
}

export interface NoteLocation {
  vault: string;
  item: string;
  /** `op://<vault>/<item>/credentials` — the ref for the note's CONCEALED `credentials` field. */
  ref: string;
}

/**
 * Resolve the vault/item/ref for the credentials note.
 *
 * Precedence per field: explicit `opts` value > `YNAB_SYNC_OP_VAULT` /
 * `YNAB_SYNC_OP_ITEM` env var > hardcoded default.
 */
export function resolveNoteLocation(opts: NoteLocationOptions = {}): NoteLocation {
  const vault = opts.vault ?? process.env.YNAB_SYNC_OP_VAULT ?? DEFAULT_VAULT;
  const item = opts.item ?? process.env.YNAB_SYNC_OP_ITEM ?? DEFAULT_ITEM;
  return { vault, item, ref: `op://${vault}/${item}/credentials` };
}

/**
 * The title `writeNote` gives the current note while it writes its replacement (DECISIONS #130).
 * Seen in 1Password only while a save runs, or after one that was interrupted.
 */
export function previousNoteTitle(item: string): string {
  return `${item}-previous`;
}

/**
 * The title the write before DECISIONS #130 gave the NEW copy, before it renamed it into place.
 * An interrupted save from that version can still have left one.
 */
export function legacyNewNoteTitle(item: string): string {
  return `${item}-new`;
}

/**
 * Also maintained independently as `OP_REF` in `mcp-servers/ynab/src/ynab-client.ts` — pinned
 * equal by a test in that workspace (`ynab-client.op.test.ts`) rather than shared via import,
 * since importing this module there would drag `node:child_process` (via `op-read.ts` →
 * `op-exec.ts`) into a file whose tests mock `child_process` before import.
 */
export const OP_REF_PATTERN = /^op:\/\/([^/]+)\/([^/]+)\/([^/]+)$/;

/**
 * Parse `op://<vault>/<item>/<field>` into its parts.
 *
 * Validates eagerly — both the ref's SHAPE (three `/`-separated segments) and each segment's
 * CHARACTER SAFETY (`assertSafeOpName`/`assertSafeOpField`, the same checks `op-read.ts`'s
 * `readOpField` applies right before shelling out) — so a malformed `YNAB_TOKEN_REF` fails
 * here, before `runMigration` ever calls `op whoami`/`op item get`/starts the credential read
 * loop, rather than surfacing deep inside that loop after those calls already ran.
 */
export function parseOpRef(ref: string): OpFieldRef {
  const m = OP_REF_PATTERN.exec(ref);
  if (!m) {
    throw new Error('Invalid 1Password reference: expected op://<vault>/<item>/<field>');
  }
  const [, vault, item, field] = m;
  assertSafeOpName('vault', vault!);
  assertSafeOpName('item', item!);
  assertSafeOpField(field!);
  return { vault: vault!, item: item!, field: field! };
}

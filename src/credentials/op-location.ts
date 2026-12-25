/**
 * The app's vault, and the name its token item is named after (DECISIONS #162, #175): explicit
 * options, then the environment, then the defaults, in one place. Also the one builder and the
 * one parser of an `op://` reference.
 */

import {
  assertSafeOpField,
  assertSafeOpName,
} from '../../mcp-servers/israeli-banks/src/op-name.js';

const DEFAULT_VAULT = 'YNAB-Automation';
const DEFAULT_ITEM = 'YNAB-Sync-Credentials';

export interface AppLocationOptions {
  /** 1Password vault name. Default: env `YNAB_SYNC_OP_VAULT`, else `'YNAB-Automation'`. */
  vault?: string;
  /** The token item's name without `-tokens`. Default: `YNAB_SYNC_OP_ITEM`, else the default. */
  item?: string;
}

export interface AppLocation {
  vault: string;
  item: string;
}

/** The app's vault and item name: an explicit option, else the variable, else the default. */
export function resolveAppLocation(opts: AppLocationOptions = {}): AppLocation {
  return {
    vault: opts.vault ?? process.env.YNAB_SYNC_OP_VAULT ?? DEFAULT_VAULT,
    item: opts.item ?? process.env.YNAB_SYNC_OP_ITEM ?? DEFAULT_ITEM,
  };
}

export interface OpFieldRef {
  vault: string;
  item: string;
  field: string;
}

/** Validate all three names and build the `op://` ref (throws without echoing a bad value). */
export function opFieldRef(ref: OpFieldRef): string {
  assertSafeOpName('vault', ref.vault);
  assertSafeOpName('item', ref.item);
  assertSafeOpField(ref.field);
  return `op://${ref.vault}/${ref.item}/${ref.field}`;
}

/**
 * Also maintained independently as `OP_REF` in `src/ynab/ynab-client.ts` — pinned
 * equal by a test beside it (`ynab-client.op.test.ts`) rather than shared via import,
 * so that the client does not depend on the app's credentials code.
 */
export const OP_REF_PATTERN = /^op:\/\/([^/]+)\/([^/]+)\/([^/]+)$/;

/**
 * Parse `op://<vault>/<item>/<field>` into its parts.
 *
 * Validates the shape (three `/`-separated parts) and each part's characters, so a malformed
 * `YNAB_TOKEN_REF` fails here, before 1Password is asked for anything.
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

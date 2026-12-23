/**
 * Argv-only `op read` for the fallback CLIs (`scripts/onezero-get-token.ts`,
 * `scripts/migrate-credentials-to-note.ts`). Never a shell string; vault/item/field
 * names are validated with the same charset the MCP server uses (`op-name.ts`).
 * `exec` is injectable so tests never spawn `op`.
 */
import {
  assertSafeOpField,
  assertSafeOpName,
} from '../../mcp-servers/israeli-banks/src/op-name.js';
import { defaultExec, execMessageOnly, type OpExec } from './op-exec.js';

export type { OpExec } from './op-exec.js';
export { assertSafeOpField } from '../../mcp-servers/israeli-banks/src/op-name.js';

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

/** `op read op://…` via argv; returns the trimmed value. */
export function readOpField(ref: OpFieldRef, exec: OpExec = defaultExec): string {
  const opRef = opFieldRef(ref);
  return execMessageOnly(exec, ['read', opRef]).trim();
}

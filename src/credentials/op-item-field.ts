/**
 * Set ONE field on an existing 1Password item without the value ever touching argv:
 * `op item get <item> --format json` → patch the field in the returned JSON →
 * `op item edit <item> --template /dev/stdin` with the item JSON on stdin (the same
 * stdin-template delivery `op-note.ts` proves works under execFileSync's socketpair).
 * Used by `scripts/onezero-get-token.ts` to save `otpLongTermToken` itself instead of
 * printing it and asking the user to paste it on a command line.
 */
import { assertSafeOpName } from '../../mcp-servers/israeli-banks/src/op-name.js';
import { defaultExec, execMessageOnly, isRecord, type OpExec } from './op-exec.js';
import { assertSafeOpField } from './op-read.js';

interface OpItemField {
  id?: string;
  label?: string;
  type?: string;
  value?: unknown;
  [key: string]: unknown;
}

export function setOpItemField(
  params: { vault: string; item: string; field: string; value: string },
  exec: OpExec = defaultExec
): void {
  const { vault, item, field, value } = params;
  assertSafeOpName('vault', vault);
  assertSafeOpName('item', item);
  assertSafeOpField(field);

  const raw = execMessageOnly(exec, ['item', 'get', item, '--vault', vault, '--format', 'json']);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The raw output can contain concealed values — never forward it or JSON.parse's snippet.
    throw new Error('Unexpected non-JSON output from "op item get"');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.fields)) {
    throw new Error('"op item get" did not return an item with a "fields" array');
  }

  const fields = parsed.fields as OpItemField[];
  const matches = fields.filter((f) => f.label === field || f.id === field);
  if (matches.length > 1) {
    // Fail loud rather than silently picking the first match — an item with the field
    // repeated across sections would otherwise have the wrong copy edited.
    throw new Error(
      `Ambiguous 1Password field "${field}": ${matches.length} fields match — edit the item by hand`
    );
  }
  const existing = matches[0];
  if (existing) {
    existing.value = value;
    existing.type = 'CONCEALED';
  } else {
    fields.push({ id: field, label: field, type: 'CONCEALED', value });
  }

  // Templates delivered via `op item edit --template` drop passkeys (per `op item edit
  // --help`) — irrelevant here since login items like OneZero don't carry one.
  execMessageOnly(
    exec,
    ['item', 'edit', item, '--vault', vault, '--template', '/dev/stdin'],
    JSON.stringify(parsed)
  );
}

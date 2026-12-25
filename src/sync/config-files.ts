/**
 * The live configuration files (`config/<kind>.json`): reading one, checking it against its
 * committed schema (`config/<kind>.schema.json`), and saying what is wrong with it. The ONE
 * validator: the web server (accounts, the dashboard's file report) and the sync worker (the
 * rules loaders) both come through here, so a file is judged the same way everywhere
 * (DECISIONS #122).
 *
 * The rules it applies:
 * - A MISSING file is a state, not an error: no accounts, no rules, no renames. The caller
 *   decides what that means; `CONFIG_GUIDANCE` says it in words.
 * - A file that cannot be read, is not JSON, or breaks its schema is unusable, and the caller
 *   gets a `ConfigFileError`: never a partial read, never a guess.
 * - A key the schema does not know (`additionalProperties: false`) is a WARNING, not a failure:
 *   the loaders have always passed such keys over, and a live file with an undocumented key
 *   must keep loading. Everything else the schema says is enforced.
 * - The payee-alias store is lenient by design (DECISIONS #69): a bad entry is passed over, so
 *   an entry-level problem there is a warning too, and only a broken file is unusable.
 * - A message never repeats a value from the file (a value can be an account or card number):
 *   it names the file, JSON-pointer paths (at most `MAX_REPORTED_PATHS`), what is wrong in the
 *   schema's own terms, and what to do. An alias key is a bank description and a login's name
 *   (or a name under its `fields`) is the user's, so each is shown as its entry number. A JSON
 *   syntax error gives a line and column, never the text around it.
 *
 * The schemas are loaded with a dynamic `import()` of the committed JSON files and compiled
 * once, with the options `config-schemas.test.ts` compiles them with. A static JSON import is
 * not an option: the root package is CommonJS to TypeScript, which refuses import attributes
 * there, and Jest deprecates a JSON import without them. The dynamic form works in Jest, tsx,
 * Vitest and webpack alike.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import Ajv, { type AnySchema, type ErrorObject, type ValidateFunction } from 'ajv';

export const CONFIG_FILE_KINDS = [
  'accounts',
  'provider-rules',
  'category-rules',
  'payee-aliases',
] as const;
export type ConfigFileKind = (typeof CONFIG_FILE_KINDS)[number];

/** How many failing paths a message names before it says "and N more". */
export const MAX_REPORTED_PATHS = 5;

/** The longest unknown key name a message quotes. */
const MAX_KEY_CHARS = 40;

/** A live file as a user sees it: relative to the project root. */
export function configFileName(kind: ConfigFileKind): string {
  return `config/${kind}.json`;
}

/** What a missing file means, and what to do about a broken one. One place, every screen. */
export const CONFIG_GUIDANCE: Record<ConfigFileKind, { missing: string; fix: string }> = {
  accounts: {
    missing:
      'No accounts are set up. Copy config/accounts.example.json to config/accounts.json and ' +
      'fill in your YNAB account ids.',
    fix:
      'Edit config/accounts.json to fix it; config/accounts.example.json shows the format and ' +
      'config/accounts.schema.json the rules.',
  },
  'provider-rules': {
    missing:
      'No provider rules, so no row is classified as a transfer, a skip or a category by rule. ' +
      'Copy config/provider-rules.example.json to config/provider-rules.json to start one.',
    fix:
      'Edit config/provider-rules.json to fix it (config/provider-rules.example.json shows the ' +
      'format), or move it away to sync with no rules.',
  },
  'category-rules': {
    missing:
      'No category conventions. Copy config/category-rules.example.json to ' +
      'config/category-rules.json to start one.',
    fix:
      'Edit config/category-rules.json to fix it (config/category-rules.example.json shows the ' +
      'format), or move it away to sync with no conventions.',
  },
  'payee-aliases': {
    missing:
      'No learned payee renames yet. The app writes this file when you import a row whose ' +
      'payee you renamed.',
    fix:
      'Its renames are not applied until it is fixed. The next import that learns a rename ' +
      'moves it to config/backups/ and starts a new file.',
  },
};

/** `<file> is missing. <what that means>`: the full sentence a caller shows. */
export function missingConfigMessage(kind: ConfigFileKind): string {
  return `${configFileName(kind)} is missing. ${CONFIG_GUIDANCE[kind].missing}`;
}

/**
 * A live config file the app cannot use. `reason` is the short form the dashboard shows after
 * the file name ("is not valid JSON at line 3, column 14: …"); `message` is the full sentence
 * with the fix. Neither ever carries a value from the file.
 */
export class ConfigFileError extends Error {
  readonly kind: ConfigFileKind;
  readonly reason: string;

  constructor(kind: ConfigFileKind, reason: string, options?: { cause?: unknown }) {
    super(`${configFileName(kind)} ${reason}. ${CONFIG_GUIDANCE[kind].fix}`, options);
    this.name = 'ConfigFileError';
    this.kind = kind;
    this.reason = reason;
  }
}

/**
 * Structural, not `instanceof`: the scenario suite and the worker can load this module through
 * two specifiers, and an error must still be recognised.
 */
export function isConfigFileError(error: unknown): error is ConfigFileError {
  if (!(error instanceof Error) || error.name !== 'ConfigFileError') return false;
  const { kind, reason } = error as Partial<ConfigFileError>;
  return typeof reason === 'string' && (CONFIG_FILE_KINDS as readonly unknown[]).includes(kind);
}

/** One problem at one place in the document. `path` is a JSON pointer, `(top level)` for the root. */
export interface ConfigIssue {
  path: string;
  message: string;
}

/** "at /a: x; /b: y and 2 more", capped at `MAX_REPORTED_PATHS`. */
export function summarizeIssues(issues: readonly ConfigIssue[]): string {
  const shown = issues.slice(0, MAX_REPORTED_PATHS).map((i) => `${i.path}: ${i.message}`);
  const more = issues.length - shown.length;
  return shown.join('; ') + (more > 0 ? ` (and ${more} more)` : '');
}

// ---------------------------------------------------------------------------
// JSON syntax
// ---------------------------------------------------------------------------

/** V8's "… in JSON at position N" (Node 22+ adds "(line L column C)", which is recomputed here). */
const POSITION = / in JSON at position (\d+)/;
const UNEXPECTED_END = /^Unexpected end of JSON input/;

function parseFailure(text: string): string | null {
  try {
    JSON.parse(text);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Whether a prefix of the text already fails somewhere before its own end. */
function failsBeforeEnd(prefix: string): boolean {
  const message = parseFailure(prefix);
  if (message === null) return false;
  const at = POSITION.exec(message);
  if (at) return Number(at[1]) < prefix.length;
  return !UNEXPECTED_END.test(message);
}

/**
 * Where JSON.parse gives up, as an offset. V8 names it for most errors; for an unexpected token
 * (a `//` comment, an unquoted word) it quotes the text instead, and the offset is found as the
 * shortest prefix that already fails before its end (every prefix of valid JSON fails only at
 * its end, so the search is monotone).
 */
function errorOffset(text: string, message: string): number {
  const at = POSITION.exec(message);
  if (at) return Number(at[1]);
  if (UNEXPECTED_END.test(message)) return text.length;
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (failsBeforeEnd(text.slice(0, mid))) hi = mid;
    else lo = mid + 1;
  }
  return lo - 1;
}

function lineAndColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const lastBreak = before.lastIndexOf('\n');
  return { line: before.split('\n').length, column: offset - lastBreak };
}

/**
 * V8's own description, when it is one of its fixed phrases ("Expected ',' or '}' after
 * property value"). A description that quotes the text is replaced: it may hold a value.
 */
function syntaxWhat(message: string): string {
  if (UNEXPECTED_END.test(message)) return 'the file ends too early';
  const described = /^(.*?) in JSON at position \d+/.exec(message)?.[1];
  // Only letters and punctuation, and every quote around exactly one character ("',' or '}'").
  const fixedPhrase =
    described !== undefined &&
    /^[A-Za-z ,'{}[\]:-]{1,80}$/.test(described) &&
    !described.replace(/'[^']'/g, '').includes("'");
  if (!fixedPhrase) return 'unexpected character';
  return described.charAt(0).toLowerCase() + described.slice(1);
}

/**
 * Why `text` is not JSON, as a reason fragment ("is not valid JSON at line 3, column 14: …"),
 * or null when it is JSON. Never quotes the text.
 */
export function describeJsonSyntaxError(text: string): string | null {
  const message = parseFailure(text);
  if (message === null) return null;
  if (text.trim() === '') return 'is empty';
  if (text.startsWith('﻿')) {
    return 'is not valid JSON: it starts with a byte-order mark; save it as UTF-8 without one';
  }
  const { line, column } = lineAndColumn(text, errorOffset(text, message));
  return `is not valid JSON at line ${line}, column ${column}: ${syntaxWhat(message)}`;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

type SchemaModule = { default: unknown };

/** Static specifiers, one per file, so every bundler sees each import. */
const SCHEMA_IMPORTS: Record<ConfigFileKind, () => Promise<SchemaModule>> = {
  accounts: () =>
    import('../../config/accounts.schema.json', {
      with: { type: 'json' },
    }),
  'provider-rules': () =>
    import('../../config/provider-rules.schema.json', {
      with: { type: 'json' },
    }),
  'category-rules': () =>
    import('../../config/category-rules.schema.json', {
      with: { type: 'json' },
    }),
  'payee-aliases': () =>
    import('../../config/payee-aliases.schema.json', {
      with: { type: 'json' },
    }),
};

let compiled: Promise<Record<ConfigFileKind, ValidateFunction>> | undefined;

/** Every schema, compiled once per process (a failed load is retried on the next call). */
function validators(): Promise<Record<ConfigFileKind, ValidateFunction>> {
  compiled ??= (async (): Promise<Record<ConfigFileKind, ValidateFunction>> => {
    // The options config-schemas.test.ts compiles with: a schema typo fails here too.
    const ajv = new Ajv({ strict: true, allErrors: true });
    const entries = await Promise.all(
      CONFIG_FILE_KINDS.map(async (kind) => {
        const schema = (await SCHEMA_IMPORTS[kind]()).default as AnySchema;
        return [kind, ajv.compile(schema)] as const;
      })
    );
    return Object.fromEntries(entries) as Record<ConfigFileKind, ValidateFunction>;
  })().catch((error: unknown) => {
    compiled = undefined;
    throw error;
  });
  return compiled;
}

/**
 * The friendlier words for a schema pattern, keyed by the pattern itself. Every `pattern` in
 * `config/*.schema.json` has an entry (`config-files.test.ts`), so a new one is worded here.
 */
export const PATTERN_WORDS: Readonly<Record<string, string>> = {
  '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$':
    'must be a YNAB account id: lowercase hex in UUID shape (00000000-0000-0000-0000-000000000000)',
  '^[0-9]{4}$': 'must be exactly 4 digits',
  // A login's vault and item (accounts.json, DECISIONS #175): `OP_NAME_PATTERN`.
  '^[\\p{L}\\p{N}][\\p{L}\\p{N} ._()-]{0,127}$':
    'must be a 1Password name of letters, digits, spaces and . _ ( ) - only; for any other ' +
    'name, use the ID',
  '^[A-Za-z0-9_]{1,64}$': 'must be a 1Password field name or ID of letters, digits and _ only',
};

/** "a, b or c". */
const orList = (values: readonly string[]): string =>
  values.join(', ').replace(/, ([^,]*)$/, ' or $1');

/**
 * Words for an enum whose bare list would not say why a value is refused, keyed by the enum's
 * place: `config/<kind>.schema.json` plus Ajv's `schemaPath`. The values listed still come from
 * the schema (`allowedValues`), never from the file. Every key names an enum in a committed
 * schema (`config-files.test.ts`).
 */
export const ENUM_WORDS: Readonly<Record<string, (allowed: readonly string[]) => string>> = {
  // A provider the scraper library knows and the app does not sync (DECISIONS #147).
  'config/accounts.schema.json#/definitions/AccountMapping/properties/provider/enum': (allowed) =>
    `must be a provider the app syncs (${orList(allowed)}): the app cannot sync another bank ` +
    'or card, so remove the account or change its provider',
  'config/category-rules.schema.json#/definitions/categoryConventionRule/properties/sign/enum': (
    allowed
  ) => `must be ${orList(allowed)}`,
  'config/category-rules.schema.json#/definitions/categoryConventionRule/properties/source/enum': (
    allowed
  ) => `must be ${orList(allowed)}`,
};

const decodePointer = (segment: string): string => segment.replace(/~1/g, '/').replace(/~0/g, '~');
const encodePointer = (segment: string): string => segment.replace(/~/g, '~0').replace(/\//g, '~1');

/** `(entry N)`: where `key` is in `object`, 1-based in file order. */
function entryOf(object: unknown, key: string): string {
  const keys = object && typeof object === 'object' ? Object.keys(object) : [];
  return `(entry ${keys.indexOf(key) + 1})`;
}

/**
 * A key the file chose is shown as its entry number: an alias (a bank description), a login's
 * name, and a name under its `fields`.
 */
function displayPath(kind: ConfigFileKind, doc: unknown, instancePath: string): string {
  if (instancePath === '') return '(top level)';
  const segments = instancePath.split('/').slice(1).map(decodePointer);
  const [top, key, inner, field, ...rest] = segments;
  if (kind === 'payee-aliases' && top === 'aliases' && key !== undefined) {
    const entry = entryOf((doc as { aliases?: unknown }).aliases, key);
    return ['', top, entry, ...segments.slice(2).map(encodePointer)].join('/');
  }
  if (kind === 'accounts' && top === 'logins' && key !== undefined) {
    const { logins } = doc as { logins: Record<string, { fields?: unknown }> };
    const shown = ['', top, entryOf(logins, key)];
    if (inner !== undefined) shown.push(encodePointer(inner));
    if (field !== undefined) {
      shown.push(inner === 'fields' ? entryOf(logins[key]?.fields, field) : encodePointer(field));
    }
    return [...shown, ...rest.map(encodePointer)].join('/');
  }
  return instancePath;
}

/** A problem at an alias entry is passed over by the store, so it is a warning, not a failure. */
function isEntryLevel(kind: ConfigFileKind, instancePath: string): boolean {
  return kind === 'payee-aliases' && /^\/aliases\/./.test(instancePath);
}

function quoteKey(key: unknown): string {
  const text = String(key);
  return JSON.stringify(text.length > MAX_KEY_CHARS ? `${text.slice(0, MAX_KEY_CHARS)}…` : text);
}

/** One schema error in words. Built from the schema's terms only, never from the instance. */
function describeSchemaError(kind: ConfigFileKind, error: ErrorObject): string {
  const params = error.params as Record<string, unknown>;
  switch (error.keyword) {
    case 'additionalProperties':
      return `unknown key ${quoteKey(params.additionalProperty)}`;
    case 'pattern':
      return PATTERN_WORDS[String(params.pattern)] ?? error.message ?? 'does not match the schema';
    case 'enum': {
      const allowed = (Array.isArray(params.allowedValues) ? params.allowedValues : []).map(String);
      const words = ENUM_WORDS[`config/${kind}.schema.json${error.schemaPath}`];
      return words ? words(allowed) : `must be one of: ${allowed.join(', ')}`;
    }
    default:
      return error.message ?? 'does not match the schema';
  }
}

/** The document's problems in schema terms: failures and warnings, one entry per path. */
export async function checkConfigDocument(
  kind: ConfigFileKind,
  doc: unknown
): Promise<{ errors: ConfigIssue[]; warnings: ConfigIssue[] }> {
  const validate = (await validators())[kind];
  if (validate(doc)) return { errors: [], warnings: [] };
  const byPath = new Map<string, ErrorObject[]>();
  for (const error of validate.errors ?? []) {
    byPath.set(error.instancePath, [...(byPath.get(error.instancePath) ?? []), error]);
  }
  const errors: ConfigIssue[] = [];
  const warnings: ConfigIssue[] = [];
  for (const [instancePath, group] of byPath) {
    const at = displayPath(kind, doc, instancePath);
    const unknownKeys = group.filter((e) => e.keyword === 'additionalProperties');
    const rest = group.filter((e) => e.keyword !== 'additionalProperties');
    if (unknownKeys.length > 0) {
      const words = unknownKeys.map((e) => describeSchemaError(kind, e));
      warnings.push({ path: at, message: words.join(', ') });
    }
    if (rest.length === 0) continue;
    // An `anyOf` reports each branch's errors too; say once what any branch would accept.
    const anyOf = rest.some((e) => e.keyword === 'anyOf');
    const required = rest
      .filter((e) => e.keyword === 'required')
      .map((e) => String((e.params as { missingProperty?: unknown }).missingProperty));
    const message = anyOf
      ? required.length > 0
        ? `must have one of: ${[...new Set(required)].join(', ')}`
        : 'must match one of the forms the schema allows'
      : [...new Set(rest.map((e) => describeSchemaError(kind, e)))].join('; ');
    if (isEntryLevel(kind, instancePath)) {
      warnings.push({ path: at, message: `passed over: ${message}` });
    } else {
      errors.push({ path: at, message });
    }
  }
  return { errors, warnings };
}

// ---------------------------------------------------------------------------
// Reading a live file
// ---------------------------------------------------------------------------

export type ConfigFileRead =
  | { status: 'missing' }
  /**
   * `text`: the file as written, whose names can be in an order `doc` cannot keep. `warnings`:
   * what the app passes over, in words, at most `MAX_REPORTED_PATHS` + a count.
   */
  | { status: 'ok'; doc: unknown; text: string; warnings: string[] };

/** The warnings as display lines, capped like the errors. */
function warningLines(issues: readonly ConfigIssue[]): string[] {
  const lines = issues.slice(0, MAX_REPORTED_PATHS).map((i) => `${i.path}: ${i.message}`);
  const more = issues.length - lines.length;
  return more > 0 ? [...lines, `and ${more} more`] : lines;
}

async function readText(
  file: string
): Promise<{ text: string } | { missing: true } | { code: string }> {
  try {
    return { text: await readFile(file, 'utf-8') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { missing: true } : { code: code ?? 'unknown error' };
  }
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    // Binding-less on purpose: V8's message quotes the text. `describeJsonSyntaxError` says
    // where it fails instead.
    return { ok: false };
  }
}

/**
 * Read one live file from `configDir` and check it against its schema. A missing file is
 * `{ status: 'missing' }`; every other problem THROWS a `ConfigFileError`. A non-ENOENT read
 * failure (EACCES, EIO) is one too: the file is there and the app cannot use it.
 */
export async function readConfigFile(
  configDir: string,
  kind: ConfigFileKind
): Promise<ConfigFileRead> {
  const read = await readText(path.join(configDir, `${kind}.json`));
  if ('missing' in read) return { status: 'missing' };
  if ('code' in read) throw new ConfigFileError(kind, `could not be read (${read.code})`);
  const parsed = parseJson(read.text);
  if (!parsed.ok) {
    throw new ConfigFileError(kind, describeJsonSyntaxError(read.text) ?? 'is not valid JSON');
  }
  const { errors, warnings } = await checkConfigDocument(kind, parsed.value);
  if (errors.length > 0) {
    throw new ConfigFileError(
      kind,
      `does not match config/${kind}.schema.json at ${summarizeIssues(errors)}`
    );
  }
  return { status: 'ok', doc: parsed.value, text: read.text, warnings: warningLines(warnings) };
}

// ---------------------------------------------------------------------------
// The dashboard's report
// ---------------------------------------------------------------------------

export type ConfigFileStatus = 'ok' | 'missing' | 'invalid';

/** One file's state for the dashboard. Text only from this module's words, never a value. */
export interface ConfigFileReport {
  file: string;
  status: ConfigFileStatus;
  /** invalid: what is wrong and where ("is not valid JSON at line 3, column 14: …"). */
  reason?: string;
  /** missing: what that means; invalid: how to fix it. */
  advice?: string;
  /** ok: what the app passes over (unknown keys, unusable alias entries). */
  warnings?: string[];
}

/**
 * Run a loader-shaped read and describe the outcome. A `ConfigFileError` for this file becomes
 * `invalid`; any other throw (a bug, an unresolvable project root) propagates.
 */
export async function reportConfigFile(
  kind: ConfigFileKind,
  read: () => Promise<{ status: 'missing' } | { status: 'ok'; warnings: string[] }>
): Promise<ConfigFileReport> {
  const file = configFileName(kind);
  try {
    const result = await read();
    if (result.status === 'missing') {
      return { file, status: 'missing', advice: CONFIG_GUIDANCE[kind].missing };
    }
    return result.warnings.length > 0
      ? { file, status: 'ok', warnings: result.warnings }
      : { file, status: 'ok' };
  } catch (error) {
    if (isConfigFileError(error) && error.kind === kind) {
      return { file, status: 'invalid', reason: error.reason, advice: CONFIG_GUIDANCE[kind].fix };
    }
    throw error;
  }
}

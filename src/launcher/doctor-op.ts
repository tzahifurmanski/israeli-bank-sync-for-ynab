/**
 * `npm run doctor`'s 1Password check (DECISIONS #149, #175): is the 1Password CLI on PATH and
 * signed in, is every item the app reads at start where `config/accounts.json` says, and does
 * each login item have every field `planCredentialSources` will ask for? One
 * `op item list --vault <vault> --format json` per vault and one
 * `op item get <item> --vault <vault> --format json` per login answer it, through the one
 * bounded runner (`src/credentials/op-exec.ts`: argv only, 120 s, SIGKILL). `op-list.ts` keeps
 * only each entry's id, title and date; `parseItemFieldNames` parses `op item get` through a
 * reviver that drops every `value` and keeps only each field's `id` and `label`.
 *
 * The calls can make 1Password ask for approval, so the check carries a notice the runner prints
 * first, and `--no-op` skips it.
 *
 * Nothing op prints reaches the output: no title but the ones the configuration names (which the
 * doctor knows already), no field values, no metadata, no error text. A failure is classified by
 * op's message and answered with fixed words. In demo mode the check refuses before any runner
 * is called; demo mode never runs `op` (DECISIONS #129).
 */
import {
  DEMO_OP_REFUSED,
  OpTimeoutError,
  execMessageOnly,
  isRecord,
  type OpExec,
} from '../credentials/op-exec.js';
import type { CredentialPlan } from '../credentials/credential-plan.js';
import { listVault, type ListedItem } from '../credentials/op-list.js';
import { parseOpRef } from '../credentials/op-location.js';
import { CredentialConfigError } from '../credentials/types.js';
import type { CheckResult, DoctorCheck } from './doctor.js';
import { cleanTerminalText } from './probe.js';

export interface OnePasswordDeps {
  /** `--no-op`: run nothing. */
  skip: boolean;
  /** Demo mode is on (`isDemoMode()`): run nothing. */
  demo: boolean;
  /** The `op` runner: `defaultExec` in production. */
  exec: OpExec;
  /** What the app reads at start, and from where; a `CredentialConfigError` for a mistake. */
  plan: () => Promise<CredentialPlan>;
  /** The app's own vault, `YNAB_SYNC_OP_VAULT`: a login with no vault of its own is in it. */
  appVault: string;
}

const NAME = '1Password';

/** Room for a settings mistake said in full, with the names it lists. */
const MAX_CONFIG_MESSAGE = 1000;

const SIGN_IN =
  "turn on the 1Password app's CLI integration (Settings, Developer), or run op signin, then " +
  'run npm run doctor again';

/** op's own words for a CLI with no usable session. Read to classify, never printed. */
const NOT_SIGNED_IN = /not (?:currently )?signed in|no accounts? (?:configured|found)/i;
const NO_SUCH_VAULT = /isn't a vault/i;
const NOT_APPROVED = /dismissed|denied|declined/i;

/** The text of what a runner threw, by shape (an exec error comes from Node's own realm). */
function messageOf(error: unknown): string {
  return isRecord(error) && typeof error.message === 'string' ? error.message : '';
}

const DEMO_RESULT: CheckResult = {
  status: 'problem',
  detail: 'not checked: YNAB_SYNC_DEMO=1 is set, and demo mode never runs 1Password (op).',
  fix: 'only npm run demo sets YNAB_SYNC_DEMO; unset it, then run npm run doctor again',
  skipped: 'demo mode',
};

/** A failed listing or item read, answered with fixed words: nothing of op's message is repeated. */
function classifyFailure(
  error: unknown,
  vault: string,
  vaultFix: string,
  login?: string
): CheckResult {
  if (error instanceof OpTimeoutError) {
    return {
      status: 'problem',
      detail: error.message,
      fix: 'run npm run doctor again and answer the 1Password prompt',
    };
  }
  if (isRecord(error) && error.code === 'ENOENT') {
    return {
      status: 'problem',
      detail: 'the 1Password CLI (op) is not installed, or not on PATH.',
      fix:
        'install it (https://developer.1password.com/docs/cli/get-started/), turn on the ' +
        "1Password app's CLI integration (Settings, Developer), then run npm run doctor again",
    };
  }
  const message = messageOf(error);
  if (message === DEMO_OP_REFUSED) return DEMO_RESULT;
  if (NO_SUCH_VAULT.test(message)) {
    return {
      status: 'problem',
      detail: `the 1Password CLI found no vault named "${vault}".`,
      fix: vaultFix,
    };
  }
  if (NOT_SIGNED_IN.test(message)) {
    return { status: 'problem', detail: 'the 1Password CLI is not signed in.', fix: SIGN_IN };
  }
  if (NOT_APPROVED.test(message)) {
    return {
      status: 'problem',
      detail: '1Password did not approve access.',
      fix: 'run npm run doctor again and approve the 1Password prompt',
    };
  }
  if (login !== undefined) {
    return {
      status: 'problem',
      detail: `the 1Password CLI could not read login "${login}" in vault "${vault}" (its message is not shown: it can hold field values).`,
      fix:
        'unlock 1Password, check that its CLI integration is on (or run op signin) and that you ' +
        `can read "${login}", then run npm run doctor again`,
    };
  }
  return {
    status: 'problem',
    detail: `the 1Password CLI could not list vault "${vault}" (its message is not shown: it can name items).`,
    fix:
      'unlock 1Password, check that its CLI integration is on (or run op signin) and that the ' +
      'vault exists, then run npm run doctor again',
  };
}

interface WantedField {
  credField: string;
  opField: string;
}

/** One 1Password item the app reads, and what for. */
interface NeededItem {
  vault: string;
  item: string;
  kind: 'ynab' | 'login' | 'tokens';
  /** The login's name; empty for the other two. */
  login: string;
  /** Fields `planCredentialSources` will ask for; empty unless `kind === 'login'`. */
  fields: readonly WantedField[];
}

/** The plan's items: a login's fields are all in one item, so its first reference names it. */
function neededItems(plan: CredentialPlan): NeededItem[] {
  const at = (ref: string, kind: NeededItem['kind'], login = ''): NeededItem => {
    const { vault, item } = parseOpRef(ref);
    return { vault, item, kind, login, fields: [] };
  };
  const logins: NeededItem[] = [];
  for (const { itemName, refs } of plan.logins) {
    const entries = Object.entries(refs);
    const first = entries[0];
    if (!first) continue;
    const { vault, item } = parseOpRef(first[1]);
    logins.push({
      vault,
      item,
      kind: 'login',
      login: itemName,
      fields: entries.map(([credField, ref]) => ({
        credField,
        opField: parseOpRef(ref).field,
      })),
    });
  }
  return [
    at(plan.ynabTokenRef, 'ynab'),
    ...logins,
    ...(plan.tokenItemRef === null ? [] : [at(plan.tokenItemRef, 'tokens')]),
  ];
}

interface ItemFieldName {
  id?: string;
  label?: string;
}

/**
 * Parse `op item get --format json` through a reviver that drops every `value` before
 * anything is kept or logged, retaining only each field's `id` and `label`.
 */
function parseItemFieldNames(raw: string): ItemFieldName[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, (key, val: unknown) => (key === 'value' ? undefined : val));
  } catch {
    // Never forward the raw output or JSON.parse's own message (it quotes a snippet).
    throw new Error('Unexpected non-JSON output from "op item get"');
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.fields)) {
    throw new Error('"op item get" did not return an item with a "fields" array');
  }
  const names: ItemFieldName[] = [];
  for (const field of parsed.fields) {
    if (!isRecord(field)) continue;
    const entry: ItemFieldName = {};
    if (typeof field.id === 'string') entry.id = field.id;
    if (typeof field.label === 'string') entry.label = field.label;
    names.push(entry);
  }
  return names;
}

function readItemFieldNames(exec: OpExec, vault: string, item: string): ItemFieldName[] {
  const raw = execMessageOnly(exec, ['item', 'get', item, '--vault', vault, '--format', 'json']);
  return parseItemFieldNames(raw);
}

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ');

/** What to change when op knows no vault of this name. */
function vaultFix(vault: string, needed: readonly NeededItem[], appVault: string): string {
  if (vault === appVault) {
    return 'create it, or set YNAB_SYNC_OP_VAULT to the vault that holds the YNAB token and your logins';
  }
  const logins = needed.filter((n) => n.vault === vault && n.kind === 'login').map((n) => n.login);
  return logins.length === 0
    ? 'correct the vault in YNAB_TOKEN_REF'
    : `correct the "vault" of ${quoted(logins)} under "logins" in config/accounts.json`;
}

/** op finds an item by its ID or by its title, in any case. */
function matches(entry: ListedItem, item: string): boolean {
  return entry.id === item || entry.title.toLowerCase() === item.toLowerCase();
}

/** What the listings and login field reads say: every item or field missing, by the configuration's own names. */
function judgeItems(
  needed: readonly NeededItem[],
  listings: ReadonlyMap<string, readonly ListedItem[]>,
  loginFields: ReadonlyMap<string, readonly ItemFieldName[]>
): CheckResult {
  const found: string[] = [];
  const fixes = new Set<string>();
  let noSavedToken = false;
  for (const { vault, item, kind, login, fields } of needed) {
    const count = (listings.get(vault) ?? []).filter((entry) => matches(entry, item)).length;
    if (count === 1) {
      if (kind === 'login') {
        const actual = loginFields.get(login) ?? [];
        for (const { credField, opField } of fields) {
          const want = opField.toLowerCase();
          if (actual.some((f) => f.label?.toLowerCase() === want || f.id?.toLowerCase() === want)) {
            continue;
          }
          const fieldLabel =
            opField === credField ? `"${opField}"` : `"${opField}" (for ${credField})`;
          found.push(
            `no field ${fieldLabel} on item "${item}" in vault "${vault}" (the login "${login}")`
          );
          fixes.add(
            'add the field to the item in 1Password, or map it under "logins" in ' +
              'config/accounts.json (README, "Set up")'
          );
        }
      }
      continue;
    }
    if (count === 0 && kind === 'tokens') {
      noSavedToken = true;
      continue;
    }
    const what = {
      ynab: 'the YNAB token',
      login: `the login "${login}"`,
      tokens: 'the saved OneZero token',
    }[kind];
    found.push(
      `${count === 0 ? 'no item' : `${count} items`} "${item}" in vault "${vault}" (${what})`
    );
    if (kind === 'tokens') {
      fixes.add('keep the newest saved OneZero token item and delete the others in 1Password');
    } else {
      const where =
        kind === 'ynab' ? 'YNAB_TOKEN_REF' : '"logins" in config/accounts.json (README, "Set up")';
      fixes.add(
        count > 1
          ? `use the ID of the right one in ${where}`
          : kind === 'ynab'
            ? 'create the item, or set YNAB_TOKEN_REF to the one that holds the token'
            : `create the item, or say where it is under ${where}`
      );
    }
  }
  if (found.length > 0) {
    return {
      status: 'problem',
      detail: `the 1Password CLI is signed in, but there is ${found.join('; ')}.`,
      fix: [...fixes].join('; '),
    };
  }
  const vaults = [...listings.keys()];
  const logins = needed.filter((n) => n.kind === 'login').length;
  const subject =
    logins === 0
      ? 'the YNAB token is'
      : `the YNAB token and ${logins} login${logins === 1 ? '' : 's'} are`;
  const fieldNote = logins === 0 ? '' : ', with every login field in place';
  return {
    status: 'ok',
    detail:
      `the 1Password CLI is signed in, and ${subject} in vault${vaults.length === 1 ? '' : 's'} ` +
      `${quoted(vaults)}${fieldNote}.` +
      (noSavedToken ? ' No OneZero token is saved yet, so OneZero will ask for a code once.' : ''),
  };
}

/** List each vault once and read each existing login's field names, stopping at the first failure. */
function checkItems(
  needed: readonly NeededItem[],
  deps: Pick<OnePasswordDeps, 'exec' | 'appVault'>
): CheckResult {
  const listings = new Map<string, ListedItem[]>();
  for (const vault of new Set(needed.map((n) => n.vault))) {
    let failure: unknown;
    const recording: OpExec = (cmd, args, input) => {
      try {
        return deps.exec(cmd, args, input);
      } catch (error) {
        failure = error;
        throw error;
      }
    };
    try {
      listings.set(vault, listVault(recording, vault));
    } catch (error) {
      return classifyFailure(failure ?? error, vault, vaultFix(vault, needed, deps.appVault));
    }
  }
  const loginFields = new Map<string, ItemFieldName[]>();
  for (const { vault, item, kind, login } of needed) {
    if (kind !== 'login') continue;
    const count = (listings.get(vault) ?? []).filter((entry) => matches(entry, item)).length;
    if (count !== 1) continue;
    let failure: unknown;
    const recording: OpExec = (cmd, args, input) => {
      try {
        return deps.exec(cmd, args, input);
      } catch (error) {
        failure = error;
        throw error;
      }
    };
    try {
      loginFields.set(login, readItemFieldNames(recording, vault, item));
    } catch (error) {
      return classifyFailure(
        failure ?? error,
        vault,
        vaultFix(vault, needed, deps.appVault),
        login
      );
    }
  }
  return judgeItems(needed, listings, loginFields);
}

/** The check, with the notice the runner prints before it when it will run `op`. */
export function onePasswordCheck(deps: OnePasswordDeps): DoctorCheck {
  let planned: Promise<NeededItem[]> | undefined;
  const needed = (): Promise<NeededItem[]> => (planned ??= deps.plan().then(neededItems));

  const notice = async (): Promise<string | undefined> => {
    let items: NeededItem[];
    try {
      items = await needed();
    } catch {
      return undefined; // silent-ok: the check itself says what is wrong, and runs no op
    }
    const calls = [...new Set(items.map((n) => n.vault))].map(
      (vault) => `op item list --vault "${vault}"`
    );
    return (
      `next, ${calls.join(' and ')} and op item get on each login (the CLI returns item JSON; ` +
      'only field IDs and labels are kept, and values are discarded without printing or logging). ' +
      '1Password may ask you to approve access. To skip this check: npm run doctor -- --no-op'
    );
  };

  return {
    name: NAME,
    notice: deps.skip || deps.demo ? undefined : notice,
    run: async (): Promise<CheckResult> => {
      if (deps.demo) return DEMO_RESULT;
      if (deps.skip) {
        return {
          status: 'warning',
          detail:
            'not checked (--no-op). A real sync needs the 1Password CLI signed in and every ' +
            'login in place.',
          fix: 'run npm run doctor without --no-op',
          skipped: '--no-op',
        };
      }
      let items: NeededItem[];
      try {
        items = await needed();
      } catch (error) {
        if (!(error instanceof CredentialConfigError)) throw error;
        return {
          status: 'problem',
          detail: `not checked: ${cleanTerminalText(error.message, MAX_CONFIG_MESSAGE)}`,
          fix: 'correct it, then run npm run doctor again',
          skipped: 'the settings need a fix',
        };
      }
      return checkItems(items, deps);
    },
  };
}

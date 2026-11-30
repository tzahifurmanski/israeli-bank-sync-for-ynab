/**
 * `npm run doctor`'s 1Password check (DECISIONS #149): is the 1Password CLI on PATH and signed
 * in, and is the credentials note the app reads at start in its vault? One `op` call answers all
 * three: `op item list --vault <vault> --format json`, through the one bounded runner
 * (`src/credentials/op-exec.ts`: argv only, 120 s, SIGKILL) and the listing the note's writer
 * already uses (`listNoteCopies`, which keeps only each entry's id, title and date).
 *
 * Why that call: a listing reads item overviews, never an item's fields, so no secret is
 * fetched, and it is the least access that also proves the vault and the note are reachable.
 * `op whoami` would prove only that a session exists, which says nothing about the vault, so it
 * would add a call without answering the question. The call can make 1Password ask for approval,
 * so the check carries a notice the runner prints first, and `--no-op` skips it.
 *
 * Nothing op prints reaches the output: no title but the note's own names (which the doctor
 * knows already), no metadata, no error text. A failure is classified by op's message and
 * answered with fixed words. In demo mode the check refuses before any runner is called; demo
 * mode never runs `op` (DECISIONS #129).
 */
import { DEMO_OP_REFUSED, OpTimeoutError, isRecord, type OpExec } from '../credentials/op-exec.js';
import { legacyNewNoteTitle, previousNoteTitle } from '../credentials/op-location.js';
import { listNoteCopies, type ListedItem } from '../credentials/op-note.js';
import { OP_NAME_PATTERN } from '../../mcp-servers/israeli-banks/src/op-name.js';
import type { CheckResult, DoctorCheck } from './doctor.js';
import { cleanTerminalText } from './probe.js';

export interface OnePasswordDeps {
  /** `--no-op`: run nothing. */
  skip: boolean;
  /** Demo mode is on (`isDemoMode()`): run nothing. */
  demo: boolean;
  /** The `op` runner: `defaultExec` in production. */
  exec: OpExec;
  /** Where the app reads its note (`resolveNoteLocation()`). */
  location: { vault: string; item: string };
}

const NAME = '1Password';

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

/** A failed listing, answered with fixed words: nothing of op's message is repeated. */
function classifyFailure(error: unknown, vault: string): CheckResult {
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
      fix: 'create it, or set YNAB_SYNC_OP_VAULT to the vault that holds the credentials note',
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
  return {
    status: 'problem',
    detail: `the 1Password CLI could not list vault "${vault}" (its message is not shown: it can name items).`,
    fix:
      'unlock 1Password, check that its CLI integration is on (or run op signin) and that the ' +
      'vault exists, then run npm run doctor again',
  };
}

/** What the listing says about the note: its own titles only, counted. */
function judgeCopies(copies: readonly ListedItem[], vault: string, item: string): CheckResult {
  const named = (title: string): number => copies.filter((c) => c.title === title).length;
  const notes = named(item);
  const legacy = legacyNewNoteTitle(item);
  if (notes === 1 && named(legacy) > 0) {
    return {
      status: 'warning',
      detail:
        `the 1Password CLI is signed in and the credentials note "${item}" is in vault ` +
        `"${vault}", but "${legacy}" is beside it: a save by an older version was interrupted, ` +
        'and the app refuses to save until one is left.',
      fix: `keep the newer one as "${item}" and delete the other in 1Password`,
    };
  }
  if (notes === 1) {
    return {
      status: 'ok',
      detail: `the 1Password CLI is signed in, and the credentials note "${item}" is in vault "${vault}".`,
    };
  }
  if (notes > 1) {
    return {
      status: 'problem',
      detail:
        `the 1Password CLI is signed in, but ${notes} items in vault "${vault}" are named ` +
        `"${item}", and the app refuses to save while there is more than one.`,
      fix:
        'keep the newer one and delete the other in 1Password (a deleted item stays in Recently ' +
        'Deleted for 30 days)',
    };
  }
  const leftover = [previousNoteTitle(item), legacy].find((title) => named(title) > 0);
  if (leftover !== undefined) {
    return {
      status: 'problem',
      detail:
        `the 1Password CLI is signed in; no item is named "${item}", but "${leftover}" is in ` +
        `vault "${vault}": an earlier save was interrupted.`,
      fix: `rename "${leftover}" to "${item}" in 1Password`,
    };
  }
  return {
    status: 'problem',
    detail: `the 1Password CLI is signed in, but vault "${vault}" has no item named "${item}".`,
    fix:
      'create the per-provider items and the ynab_api_token item, then run ' +
      'npm run setup:credentials (README, "Set up", step 3)',
  };
}

/** A name `op` could misread (a leading `-` reads as a flag) is refused before any call. */
function unsafeName(location: { vault: string; item: string }): CheckResult | null {
  const rule = '(only letters, digits, spaces, ".", "_", "(", ")" and "-", not first, are allowed)';
  for (const [kind, value, variable] of [
    ['vault', location.vault, 'YNAB_SYNC_OP_VAULT'],
    ['item', location.item, 'YNAB_SYNC_OP_ITEM'],
  ] as const) {
    if (!OP_NAME_PATTERN.test(value)) {
      return {
        status: 'problem',
        detail: `the ${kind} name from ${variable} cannot be passed to op ${rule}.`,
        fix:
          kind === 'vault'
            ? `set ${variable} to the vault that holds the credentials note`
            : `set ${variable} to the credentials note's title, or unset it`,
      };
    }
  }
  return null;
}

/** The check, with the notice the runner prints before it when it will run `op`. */
export function onePasswordCheck(deps: OnePasswordDeps): DoctorCheck {
  const refused = unsafeName(deps.location);
  const willRun = !deps.skip && !deps.demo && refused === null;
  const vault = cleanTerminalText(deps.location.vault);
  return {
    name: NAME,
    notice: willRun
      ? `next, op item list --vault "${vault}" (item titles only, never an item's content). ` +
        '1Password may ask you to approve access. To skip this check: npm run doctor -- --no-op'
      : undefined,
    run: (): CheckResult => {
      if (deps.demo) return DEMO_RESULT;
      if (deps.skip) {
        return {
          status: 'warning',
          detail:
            'not checked (--no-op). A real sync needs the 1Password CLI signed in and the ' +
            'credentials note in place.',
          fix: 'run npm run doctor without --no-op',
          skipped: '--no-op',
        };
      }
      if (refused !== null) return refused;
      const { item } = deps.location;
      let failure: unknown;
      const recording: OpExec = (cmd, args, input) => {
        try {
          return deps.exec(cmd, args, input);
        } catch (error) {
          failure = error;
          throw error;
        }
      };
      let copies: ListedItem[];
      try {
        copies = listNoteCopies(recording, deps.location.vault, item);
      } catch (error) {
        return classifyFailure(failure ?? error, vault);
      }
      return judgeCopies(copies, vault, cleanTerminalText(item));
    },
  };
}

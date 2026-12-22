/**
 * The error-code catalogue (DECISIONS #170): every code a log record's `error.code` may carry,
 * with what it means, the usual cause and what to look at next. A person or an agent who finds a
 * code in `data/logs/events.jsonl` reads it here or in the table of
 * `docs/reference/observability.md`, which `src/ci/observability-docs.test.ts` holds equal.
 *
 * A code names WHAT FAILED, never who or how much: no account, provider or value. It is stable
 * once released: a code is added or retired, never given another meaning. Pure.
 */

export interface ErrorCodeInfo {
  /** What the code says happened, in one sentence. */
  readonly meaning: string;
  /** The usual cause. */
  readonly likelyCause: string;
  /** What to look at next. */
  readonly check: string;
}

export const ERROR_CODES = {
  UNCODED: {
    meaning: 'A failure logged through the old helper, which has no code yet.',
    likelyCause: 'The call site still uses logServer and has not moved to logEvent.',
    check: 'Read the message and the stack; give the call site a code when you fix it.',
  },
  CREDENTIALS_LOAD_FAILED: {
    meaning: 'The server started without its 1Password credentials.',
    likelyCause: '1Password was locked, the prompt was not answered, or the note is missing.',
    check: 'Run npm run doctor, then retry from the credentials screen.',
  },
  REQUEST_UNHANDLED: {
    meaning: 'A page or a route failed outside its own error handling.',
    likelyCause: 'A defect: a handler threw past its catch, or a page could not render.',
    check: "Match the record's digest with the reference on the error screen, then read the stack.",
  },
  SERVER_STOPPED_UNCLEANLY: {
    meaning: 'The previous server run ended without its stop record.',
    likelyCause:
      'It crashed, was killed, its terminal was closed, or the machine lost power. With pidInUse true it may still be running.',
    check: "Read that run's last records: npm run logs -- run, with the record's previousBootId.",
  },
  UNCAUGHT_ERROR: {
    meaning: 'An error or a rejected promise that no code caught.',
    likelyCause: 'A defect: a promise nobody awaited, or a callback that threw.',
    check: 'Read the stack for the first frame in this repository, and handle the failure there.',
  },
  CONFIG_FILE_UNUSABLE: {
    meaning: 'A file in config/ is there but could not be used.',
    likelyCause: 'A typing mistake: the file is not valid JSON or breaks its schema.',
    check: 'The message names the file and the place; its .example.json file shows the format.',
  },
  LOG_UNREADABLE: {
    meaning: 'The server could not read its own earlier log.',
    likelyCause: 'data/logs or a file in it belongs to another user, or is a symbolic link.',
    check: 'Look at the owner and permissions of data/logs; the error names the file.',
  },
  LOG_RECORDS_LOST: {
    meaning: 'Records are missing from the log at this point.',
    likelyCause: 'The disk was full, data/logs could not be written, or a flood filled the queue.',
    check: 'Check free space and the permissions of data/logs; the count is on the record.',
  },
} as const satisfies Record<string, ErrorCodeInfo>;

export type ErrorCode = keyof typeof ERROR_CODES;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODES, value);
}

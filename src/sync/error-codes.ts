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
  REQUEST_INVALID: {
    meaning: 'A route refused a request it could not use.',
    likelyCause: 'A page of an older build is still open, or another program called the route.',
    check: 'Reload the page. The error text says which part of the request was wrong.',
  },
  REQUEST_FORBIDDEN: {
    meaning: "A request was not addressed to this machine, or was not the app's own.",
    likelyCause:
      'The app was opened by another name than localhost, or a page of another site or port called it.',
    check:
      "Open the app at http://localhost with its port. The record's reason says which check refused.",
  },
  REQUEST_NOT_FOUND: {
    meaning: 'A route was asked for something that is not there.',
    likelyCause:
      'A session file or a row was removed, or the page follows a job of a server that restarted.',
    check: 'Look for a server.started record just before it, and for the file in data/sessions.',
  },
  REQUEST_CONFLICT: {
    meaning: 'A route refused a request because of the state things are in.',
    likelyCause:
      'Something changed since the page loaded: a job is running, a session is finished, a check is stale.',
    check: 'Read the error text, and the reason or job the record names, then reload the page.',
  },
  REQUEST_NOTICE_PENDING: {
    meaning: "A route needs YNAB's third-party notice to be acknowledged first.",
    likelyCause: 'The notice was never acknowledged on this machine, or its text has changed.',
    check: 'Open the app and acknowledge the notice.',
  },
  REQUEST_TOO_SOON: {
    meaning: 'A route refused a request that came too soon after another one.',
    likelyCause: 'A second OneZero phone call was asked for at once, or a page reports in a loop.',
    check: 'Wait a minute and try again.',
  },
  REQUEST_FAILED: {
    meaning: 'A route could not do what it was asked to.',
    likelyCause:
      'YNAB or the disk failed, a file in data/ is damaged, or a defect: the error says which.',
    check: 'Read the error and its stack, then the other records of the same trace.',
  },
  UPSTREAM_FAILED: {
    meaning: 'A service the app called refused, failed or did not confirm.',
    likelyCause: 'YNAB or OneZero was down, slow, or refused the request.',
    check: 'Read the error text, then the records of the same trace just before it.',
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
  BROWSER_ERROR: {
    meaning: "An error nothing caught in the app's page.",
    likelyCause: 'A defect in a screen, or a page of an older build left open after an update.',
    check: "Open the first of the record's frames under web/.next/static at that line and column.",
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

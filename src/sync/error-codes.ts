/**
 * The error-code catalogue (DECISIONS #170): every code a log record's `error.code` may carry,
 * with what it means, the usual cause and what to look at next. A person or an agent who finds a
 * code in `data/logs/events.jsonl` reads it here or in the table of
 * `docs/reference/observability.md`, which `src/ci/observability-docs.test.ts` holds equal.
 *
 * `todo` is for the person at the screen, not the one reading the log: the sync screen shows it
 * under a failure (DECISIONS #180).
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
  /** What the sync screen tells the user to do, in one line; only on a code it shows. */
  readonly todo?: string;
}

export const ERROR_CODES = {
  CREDENTIALS_LOAD_FAILED: {
    meaning: 'The app has no 1Password credentials.',
    likelyCause:
      '1Password was locked, the prompt was not answered, or a login is not where config/accounts.json says.',
    check: 'Run npm run doctor, then retry from the credentials screen.',
  },
  CREDENTIALS_SAVE_FAILED: {
    meaning: 'The OneZero token or phone could not be saved to 1Password.',
    likelyCause: '1Password was locked, the prompt was not answered, or two items share the title.',
    check: 'Read the error, unlock 1Password and press Retry save before the app is stopped.',
  },
  ONEZERO_EXCHANGE_FAILED: {
    meaning: 'OneZero took the phone code but gave no long-lived token.',
    likelyCause:
      'OneZero did not answer, or refused the login: its email or password may be wrong.',
    check:
      'Read the path and status in the error; the next sync works, the one after needs a code.',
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
  JOB_FAILED: {
    meaning: 'A sync or a balance check failed as a whole.',
    likelyCause:
      'A file in config/ or the credentials could not be used, or the worker ended early.',
    check: 'Read the error text, then the other records of the same job: npm run logs -- job.',
    todo: 'Do what the message says, then start it again from the dashboard.',
  },
  JOB_ACCOUNT_FAILED: {
    meaning: 'One account of a job failed. Any other account of the job goes on.',
    likelyCause: 'The bank refused or did not answer; the errorType says which kind it was.',
    check:
      "Read that account's worker.account_failed record, and bank.fetch_failed if there is one.",
    todo: "Try once more; if it fails again, run npm run logs -- failures in the app's folder.",
  },
  SIGN_IN_REFUSED: {
    meaning: "The bank did not accept an account's sign-in.",
    likelyCause: 'A wrong or expired password, or a sign-in step nobody finished.',
    check: "Sign in on the bank's website with the login saved in 1Password.",
    todo: "Check that the username and password work on the bank's website, save them in 1Password, restart the app and sync again.",
  },
  BANK_BLOCKED: {
    meaning: "A bank's bot protection or rate limit refused the app.",
    likelyCause: 'Several syncs in a short time from this internet connection.',
    check: 'Count the recent sign-ins to that bank: npm run logs -- failures.',
    todo: 'Wait a few hours before you sync this account again; another attempt now can make the block last longer.',
  },
  CARD_COMPANY_BLOCKED: {
    meaning: 'Isracard or Amex blocked the app.',
    likelyCause: 'Their block is by internet address, after several recent syncs, and lasts days.',
    check: 'Count the recent sign-ins to them: npm run logs -- failures.',
    todo: 'Wait one to a few days, then sync one card at a time with a short lookback; trying sooner can make the block last longer.',
  },
  BOT_CHECK_UNANSWERED: {
    meaning: "A bank's Cloudflare check was not completed in the browser window.",
    likelyCause: 'The "verify you are human" box was not ticked in time.',
    check: 'Watch the Chromium window during the next sync.',
    todo: 'Sync again from the dashboard and tick "verify you are human" in the browser window when it shows.',
  },
  CHROME_MISSING: {
    meaning: 'The Chrome that bank sign-ins use is not installed.',
    likelyCause: 'A fresh install, or a scraper update that pins another Chrome.',
    check: 'Run npm run doctor.',
    todo: "Run npx puppeteer browsers install chrome in the app's folder, then sync again.",
  },
  ONEZERO_TOKEN_EXPIRED: {
    meaning: 'OneZero no longer accepts the saved token.',
    likelyCause: 'A sign-in on the OneZero phone app, or the token was revoked.',
    check: 'Refresh the token on the sync screen.',
    todo: 'Press Refresh token and enter the code from the phone call, then sync again.',
  },
  BANK_UNREACHABLE: {
    meaning: "A bank's site or service did not answer in time.",
    likelyCause: "The internet connection, or trouble on the bank's side.",
    check: 'Read bank.fetch_failed of the same job.',
    todo: "Check your internet connection and that the bank's website works, then retry.",
  },
  ACCOUNT_SETUP_NEEDED: {
    meaning: 'An account needs a change here before it can be synced or checked.',
    likelyCause: 'A file in config/ needs a fix, or a waiting review has to be finished.',
    check: 'Read the message: it says what to change. npm run doctor checks the config files.',
    todo: 'Do what the message says, then start it again from the dashboard.',
  },
  RETRY_OUT_OF_DATE: {
    meaning: 'A retry of missing dates was refused: its partly synced session has moved on.',
    likelyCause: 'The review was finished, or a newer sync replaced it, in another tab.',
    check: 'Open the review: it shows what still waits.',
    todo: 'Open the review, or sync this account again from the dashboard.',
  },
  WORKER_SPAWN_FAILED: {
    meaning: 'The server could not start the sync worker or hand it its job.',
    likelyCause: 'The install is incomplete, or the worker ended before it read its job.',
    check: 'Run npm install, then read the worker lines of the same job.',
  },
  WORKER_DIED: {
    meaning: 'The worker process ended before it reported the end of its job.',
    likelyCause:
      'It crashed (an exitCode), or something killed it (a signal; SIGKILL can be a machine out of memory).',
    check: "Find the job's last worker.step_started with no worker.step_ended: it ended there.",
  },
  WORKER_SILENT: {
    meaning: 'The worker reported nothing for too long, so the server stopped it.',
    likelyCause: 'A browser window waited for a person who did not answer, or a page hung.',
    check: "Find the job's last worker.step_started with no worker.step_ended: it hung there.",
  },
  WORKER_OUTPUT_UNUSABLE: {
    meaning: 'The server could not use a line the worker reported.',
    likelyCause:
      'A library printed to the output that carries the events, or a defect in an event.',
    check: 'Read the why of the record, then the worker records just before it.',
  },
  WORKER_LEFTOVER_KEPT: {
    meaning: "A worker's temporary browser folder is still there.",
    likelyCause: 'A browser was still writing to it, or its permissions changed.',
    check: 'Close any leftover Chrome for Testing, then delete the folder the error names.',
  },
  WORKER_CRASHED: {
    meaning: 'An error nothing caught ended the worker.',
    likelyCause: 'A defect, or a failure of the machine such as a closed pipe or a full disk.',
    check: 'Read the stack for the first frame in this repository.',
  },
  WORKER_LANE_FAILED: {
    meaning: "One bank's accounts stopped part way, outside any single account.",
    likelyCause: 'A defect in how the worker orders sign-ins and pauses.',
    check: 'Read the stack. Accounts of that bank with no account_failed record never ran.',
  },
  WORKER_SETUP_FAILED: {
    meaning: 'The worker stopped before any sign-in.',
    likelyCause: 'A rules file in config/ could not be used, or YNAB refused or did not answer.',
    check: 'Read the error, then the ynab.call_failed records of the same job.',
  },
  ACCOUNT_FAILED: {
    meaning: "An account's sync or check stopped on an error.",
    likelyCause: 'The bank failed, YNAB failed, or a defect: the stack says where.',
    check: "Read the stack, and the job's bank.fetch_failed record for the same account.",
  },
  LOGIN_HISTORY_UNREADABLE: {
    meaning: 'The results of earlier sign-ins could not be read.',
    likelyCause: 'data/sync-timings or a file in it is damaged or belongs to another user.',
    check: 'Look at the files and permissions of data/sync-timings.',
  },
  CHECK_NOT_SAVED: {
    meaning: 'A sync saved no balance check for an account.',
    likelyCause:
      'data/reconcile cannot be written, YNAB gave no cleared balance, the bank listed no account or gave no balance, or a defect.',
    check:
      'Read the message and any error. The earlier check stays; checking the balance again replaces it.',
  },
  BANK_FETCH_FAILED: {
    meaning: "The bank's site or service did not let the app sign in or download.",
    likelyCause: 'A wrong password, a block, a page that changed, or a bank that is down.',
    check: 'Read scraperError and the text; AGENTS.md has what each bank does.',
  },
  BANK_NO_ACCOUNT: {
    meaning: 'The bank accepted the sign-in and listed no account.',
    likelyCause: 'The login has no active account or card, or the bank changed its answer.',
    check: "Sign in to the bank's site with the same login and see what it lists.",
  },
  BANK_ENTRIES_DROPPED: {
    meaning: 'The bank sent something the app could not read, so it was passed over.',
    likelyCause: 'A date or a sum in a form the app does not know.',
    check:
      'Read what it names. If a bill, or the day of a row, is missing, compare it with the bank and look at the parser.',
  },
  YNAB_CALL_FAILED: {
    meaning: 'A request to YNAB did not succeed.',
    likelyCause: 'YNAB was down, slow or out of reach, or refused the request.',
    check: 'outcome and status say which: 401 is the token, 429 the hourly limit, 5xx is YNAB.',
    todo: 'Check your internet connection and try again; after a 401, fix the YNAB token in 1Password and restart the app; after a 429, wait an hour.',
  },
  YNAB_RATE_LIMITED: {
    meaning: "YNAB's limit of requests an hour was reached.",
    likelyCause: 'Many syncs or checks in one hour, or another app with the same token.',
    check: 'Count the ynab.call records of the last hour; wait for the hour to pass.',
  },
  IMPORT_ROW_REFUSED: {
    meaning: "The app's own check stopped a row before it was sent to YNAB.",
    likelyCause:
      'No category, a category its amount may not have, or a payee that names a transfer.',
    check: "Read the error of the row in the session's importAttempts, then fix the row in review.",
  },
  IMPORT_ROW_UNBUILDABLE: {
    meaning: 'The app could not build the request for a row that passed its checks.',
    likelyCause: 'A defect: the approval rule let through a row the request cannot describe.',
    check:
      "Read the error of the row in the session's importAttempts, then src/sync/ynab-payloads.ts.",
  },
  IMPORT_ROW_HELD: {
    meaning: 'A row was held back because an earlier, unanswered import may have created it.',
    likelyCause: 'YNAB did not answer that import, and the row has no import id to compare by.',
    check: 'Sync the account again: the new sync offers the row only if YNAB does not have it.',
  },
  IMPORT_ROW_UNCONFIRMED: {
    meaning: 'YNAB knows a row, and the app could not read back whether it is still there.',
    likelyCause: 'YNAB failed on the read after an earlier import it did not answer.',
    check: 'Import again once YNAB answers; the row is still approved.',
  },
  IMPORT_CREATE_REFUSED: {
    meaning: 'YNAB refused the new rows, so none of them was created.',
    likelyCause:
      'A category or a payee was deleted in YNAB since the sync, or the token was refused.',
    check: "Read the error in the session's importAttempts and the status of ynab.call_failed.",
  },
  IMPORT_CREATE_UNANSWERED: {
    meaning: 'YNAB gave no clear answer to the new rows, so it may have created them.',
    likelyCause: 'A timeout, a lost connection, or an error at YNAB.',
    check:
      'Import again: a row with an import id is never created twice, the others are held back.',
  },
  IMPORT_UPDATE_FAILED: {
    meaning: 'An update of a pending row failed, or could not be confirmed.',
    likelyCause: 'The transaction was deleted in YNAB, or YNAB failed or did not answer.',
    check: 'Look at the row in YNAB. import.accepted lists the updates YNAB took.',
  },
  IMPORT_SPLIT_NOT_APPLIED: {
    meaning: 'YNAB accepted an update but did not split the transaction.',
    likelyCause: 'The transaction is an occurrence of a scheduled one, which YNAB does not split.',
    check: 'Split it in YNAB directly.',
  },
  IMPORT_NOT_SAVED: {
    meaning: 'An import wrote to YNAB, or may have, and its session file could not be saved.',
    likelyCause: 'The disk is full, or data/sessions cannot be written.',
    check:
      'Never import this session again: sync the account. import.accepted of the trace has the ids.',
  },
  RECONCILE_UNVERIFIED: {
    meaning: 'YNAB did not confirm that every row of a reconcile change landed.',
    likelyCause: 'YNAB refused the request, did not answer, or left a row as it was.',
    check:
      'With a reconcile.completed after it, the read-back found every row; else route.failed says why.',
  },
  RECONCILE_FILE_UNUSABLE: {
    meaning: 'A file under data/reconcile could not be read, so the account shows none.',
    likelyCause: 'Its permissions, a hand edit, or a file that a newer version of the app wrote.',
    check: 'Open the file of that account; checking the balance again replaces a stored check.',
  },
  RECONCILE_LISTS_KEPT: {
    meaning: 'A balance check could not be compared with YNAB as it is now.',
    likelyCause: 'YNAB did not answer, or refused the read.',
    check:
      'Read the error, then reload the page; until then the check is shown as stored, or as not compared when a sync saved it.',
  },
  SESSION_NOT_SAVED: {
    meaning: 'A small change to a session file could not be saved.',
    likelyCause: 'The disk is full, or data/sessions cannot be written.',
    check: 'Check free space and the permissions of data/sessions.',
  },
  STORE_CAPTURE_FAILED: {
    meaning: 'The learned payees or the ledger of decisions did not get what a review decided.',
    likelyCause: 'The store file could not be read or written.',
    check: 'Read the error. Closing the session again retries the ledger, never the payees.',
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
  LOG_NO_FILE: {
    meaning: 'The server could not find the project folder, so it writes no log file.',
    likelyCause: 'It was started from outside the project.',
    check: 'Start the app with npm run app from the project folder.',
  },
  STORE_FILE_UNUSABLE: {
    meaning: "One of the app's own files under data/ or config/ cannot be read, or not all of it.",
    likelyCause: 'It was edited by hand, a newer version wrote it, or it cannot be read.',
    check:
      'Read the message: it names the file, what is wrong and, if one was kept, where the copy is.',
  },
  STORE_SNAPSHOT_FAILED: {
    meaning: 'A store was written without its daily copy.',
    likelyCause: 'The disk is full, or the backups folder beside the store cannot be written.',
    check: 'Check free space and the permissions of the backups folder.',
  },
  SESSION_FILE_SKIPPED: {
    meaning: 'A file in data/sessions cannot be read as a session, so no screen shows it.',
    likelyCause: 'It was edited by hand, a newer version wrote it, or it cannot be read.',
    check: 'Read the message: it names the file. Its rows wait there until it can be read.',
  },
  SESSION_NAME_MISMATCH: {
    meaning: 'A session file does not have the name its id asks for, so retention keeps it.',
    likelyCause: 'The file was copied or renamed by hand.',
    check: 'Compare the names in data/sessions with the id inside each file.',
  },
  SESSION_RETENTION_FAILED: {
    meaning: 'Finished sessions that are past the retention setting are still there.',
    likelyCause: 'data/sessions cannot be read or written.',
    check: 'Check the permissions of data/sessions; the next import or start tries again.',
  },
  CONFIG_VALUE_IGNORED: {
    meaning: 'A setting in the environment has a value the app cannot use.',
    likelyCause: 'A typing error in .env, or a value outside the allowed range.',
    check: 'Read the message: it names the setting and what is used instead.',
  },
  CONFIG_FILE_OPEN: {
    meaning: 'A file that holds a private key can be read by other users of this computer.',
    likelyCause: 'It was copied without tightening its permissions.',
    check: 'Run the chmod command the message gives.',
  },
  DEMO_START_REFUSED: {
    meaning: 'A server in demo mode did not start, to keep the demo away from real data.',
    likelyCause: 'Demo mode was switched on by hand and not by npm run demo.',
    check: 'Start the demo with npm run demo, and remove YNAB_SYNC_DEMO from the environment.',
  },
  DEMO_NETWORK_REFUSED: {
    meaning: 'Something in the demo tried to reach the network, which the demo never does.',
    likelyCause: 'A demo path runs code that is meant for a real sync.',
    check: 'Read the message: it names the addresses. No connection was made.',
  },
  MACOS_NOTIFICATION_FAILED: {
    meaning: 'The server could not post a macOS notification via osascript.',
    likelyCause: 'osascript exited with an error or timed out.',
    check: 'Read the error in the log; macOS notifications can be toggled off on the dashboard.',
  },
  TAB_NOTIFICATION_FAILED: {
    meaning: 'The server could not push a notification to an open browser tab stream.',
    likelyCause: 'The tab SSE stream closed or threw while the server was writing an event.',
    check: 'Read the error in the log; the tab reconnects on reload.',
  },
} as const satisfies Record<string, ErrorCodeInfo>;

export type ErrorCode = keyof typeof ERROR_CODES;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODES, value);
}

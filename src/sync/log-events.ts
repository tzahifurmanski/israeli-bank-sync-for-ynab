/**
 * The event catalogue (DECISIONS #170): every event the app may write to its log, the level it is
 * written at and the attributes it may carry. `logEvent` (`./log-file.ts`) takes only these: an
 * unknown event or attribute does not compile, and an attribute that slips past the types is
 * dropped at run time.
 *
 * LEVELS. `error`: something failed and a person has to act. `warn`: degraded, retried or fell
 * back, and the work went on. `info`: a state change worth knowing later.
 *
 * NEVER AN ATTRIBUTE: a payee, a memo, a bank description, an amount or a balance.
 * `log-events.test.ts` refuses an attribute named like one. Pure.
 */

export type LogLevel = 'error' | 'warn' | 'info';

/**
 * What an attribute holds. `text` is redacted like a message. `id` is a machine id (a UUID or
 * lower-case hex, see `isMachineId` in `./log-record.ts`), kept whole so records can be joined on
 * it, unless all of it is a known secret; a value of any other shape is treated as `text`. `ids` is
 * a list of them, written as one text with a space between them.
 */
export type AttrKind = 'text' | 'id' | 'ids' | 'number' | 'boolean';

export interface EventInfo {
  /** The level it is always written at. */
  readonly level: LogLevel;
  readonly meaning: string;
  readonly attrs: Readonly<Record<string, AttrKind>>;
  /**
   * Written to the file only: an ordinary success, or something another site can cause at will,
   * would bury what the terminal is watched for.
   */
  readonly fileOnly?: true;
  /**
   * How often a minute the same record is written before it is counted instead (`REPEAT_LIMIT`
   * unless given). High for an event whose trace a person is shown: a counted record's trace is
   * in no record, so the reference would lead nowhere.
   */
  readonly repeats?: number;
  /**
   * The sync worker may write it. The server takes a worker's record only for these, so nothing
   * the worker prints can pass for a record about the server itself.
   */
  readonly worker?: true;
}

/** A bulk edit is one request a row, so this many can be the same but for their trace. */
const TRACED_REPEATS = 300;

/** What a step of the worker is about, on the record that opens it and the one that ends it. */
const STEP_ATTRS = {
  step: 'text',
  login: 'text',
  window: 'text',
  waitsOnUser: 'boolean',
  reason: 'text',
} as const;

export const LOG_EVENTS = {
  'log.repeated': {
    level: 'warn',
    meaning: 'The same record came again and again; the repeats were counted, not written.',
    attrs: { of: 'text', count: 'number' },
  },
  'log.records_lost': {
    level: 'warn',
    meaning: 'Records were lost here: the queue was full, or the file could not be written.',
    attrs: { count: 'number', since: 'text', reason: 'text' },
  },
  'log.unreadable': {
    level: 'warn',
    meaning: 'The log of earlier runs could not be read when the server started.',
    attrs: {},
  },
  'log.no_file': {
    level: 'error',
    meaning: 'The server found no place for its log, so its terminal is the only one.',
    attrs: {},
  },
  'worker.stderr': {
    level: 'info',
    meaning: "One line of the sync worker's error output, with its job id.",
    attrs: {},
  },
  'job.started': {
    level: 'info',
    meaning: 'A sync or a balance check started, with its worker about to be spawned.',
    attrs: { kind: 'text', accounts: 'number', providers: 'text' },
  },
  'job.completed': {
    level: 'info',
    meaning: 'A job reached its end; the accounts that failed have records of their own.',
    attrs: { kind: 'text', synced: 'number', failed: 'number' },
  },
  'job.cancelled': {
    level: 'info',
    meaning: 'A job ended because a person cancelled it.',
    attrs: { kind: 'text', synced: 'number', failed: 'number' },
  },
  'job.failed': {
    level: 'error',
    meaning: 'A job as a whole failed: it could not start, or its worker did not finish.',
    attrs: { kind: 'text', errorType: 'text', synced: 'number', failed: 'number' },
  },
  'job.account_failed': {
    level: 'warn',
    meaning: 'One account of a job failed, with the text the screen shows for it.',
    attrs: { errorType: 'text' },
  },
  'job.cancel_requested': {
    level: 'info',
    meaning: 'A person asked for a running job to stop.',
    attrs: { workerRunning: 'boolean' },
  },
  'worker.spawned': {
    level: 'info',
    meaning: 'The server started a worker process for a job.',
    attrs: { pid: 'number' },
    fileOnly: true,
  },
  'worker.spawn_failed': {
    level: 'error',
    meaning: 'The worker process could not be started, or could not be given its job.',
    attrs: { stage: 'text' },
  },
  'worker.exited': {
    level: 'info',
    meaning: 'A worker process ended after its job was over.',
    attrs: { pid: 'number', exitCode: 'number', signal: 'text' },
    fileOnly: true,
  },
  'worker.died': {
    level: 'error',
    meaning: 'A worker process ended before its job was over.',
    attrs: { pid: 'number', exitCode: 'number', signal: 'text' },
  },
  'worker.silent': {
    level: 'error',
    meaning: 'A worker reported nothing for too long and was stopped.',
    attrs: { limitMs: 'number' },
  },
  'worker.signalled': {
    level: 'info',
    meaning: 'The server sent a signal to a worker, or to a browser it left behind.',
    attrs: { target: 'text', pid: 'number', signal: 'text', delivered: 'boolean' },
    fileOnly: true,
  },
  'worker.output_unusable': {
    level: 'error',
    meaning: 'A line the worker reported could not be used; its content is never logged.',
    attrs: { why: 'text' },
  },
  'worker.leftover_kept': {
    level: 'warn',
    meaning: "A worker's temporary browser folder could not be removed.",
    attrs: {},
  },
  'worker.started': {
    level: 'info',
    meaning: 'The worker process read its job and is starting on it.',
    attrs: { pid: 'number', node: 'text', kind: 'text', accounts: 'number' },
    fileOnly: true,
    worker: true,
  },
  'worker.step_started': {
    level: 'info',
    meaning: 'The worker began a step. With no step_ended beside it, the worker ended inside it.',
    attrs: STEP_ATTRS,
    fileOnly: true,
    repeats: TRACED_REPEATS,
    worker: true,
  },
  'worker.step_ended': {
    level: 'info',
    meaning: 'A step of the worker ended: how, and after how long.',
    attrs: {
      ...STEP_ATTRS,
      outcome: 'text',
      rows: 'number',
      loginSubmitted: 'boolean',
      loginMatchesSaved: 'boolean',
      loginStatus: 'number',
    },
    fileOnly: true,
    repeats: TRACED_REPEATS,
    worker: true,
  },
  'worker.stopping': {
    level: 'warn',
    meaning: 'The worker was told to stop, or the server that started it is gone.',
    attrs: { reason: 'text' },
    worker: true,
  },
  'worker.forced_exit': {
    level: 'warn',
    meaning: 'The worker did not reach the end of its step in time after it was told to stop.',
    attrs: { graceMs: 'number' },
    worker: true,
  },
  'worker.crashed': {
    level: 'error',
    meaning: 'An error nothing caught ended the worker.',
    attrs: { origin: 'text' },
    worker: true,
  },
  'worker.lane_failed': {
    level: 'error',
    meaning: "An error outside any account ended one bank's turn; the other banks went on.",
    attrs: {},
    worker: true,
  },
  'worker.setup_failed': {
    level: 'error',
    meaning: 'The worker could not begin: a rules file or the first reads from YNAB failed.',
    attrs: { stage: 'text' },
    worker: true,
  },
  'worker.account_failed': {
    level: 'warn',
    meaning: 'Why an account failed, as the worker caught it: the stack and the causes.',
    attrs: { errorType: 'text' },
    fileOnly: true,
    worker: true,
  },
  'worker.history_unreadable': {
    level: 'warn',
    meaning: 'Results of earlier sign-ins could not be read, so a sign-in may not be repeated.',
    attrs: {},
    worker: true,
  },
  'worker.check_not_saved': {
    level: 'warn',
    meaning: 'A sync saved no balance check for an account; the sync itself was not changed.',
    attrs: {},
    worker: true,
  },
  'session.superseded_close_failed': {
    level: 'warn',
    meaning: 'Closing an older open session of the same account failed after a sync.',
    attrs: {},
  },
  'bank.fetch_failed': {
    level: 'warn',
    meaning: "A bank's sign-in or download failed, in the scraper's own words.",
    attrs: { scraperError: 'text', errorType: 'text', login: 'text', retryable: 'text' },
    fileOnly: true,
    worker: true,
  },
  'bank.no_account': {
    level: 'warn',
    meaning: 'A sign-in worked but the bank returned no account, so no row was read.',
    attrs: { login: 'text', window: 'text' },
    worker: true,
  },
  'bank.rows_after_window': {
    level: 'info',
    meaning: 'Rows dated after the last day asked for were left out, as they should be.',
    attrs: { count: 'number' },
    fileOnly: true,
    worker: true,
  },
  'bank.entries_dropped': {
    level: 'warn',
    meaning:
      'Something the bank sent could not be read: an entry, or a part of one, was passed over.',
    attrs: { what: 'text', count: 'number' },
    worker: true,
  },
  'match.completed': {
    level: 'info',
    meaning: "How an account's rows were matched to YNAB, counted by the rule that matched them.",
    attrs: {
      rules: 'text',
      fetched: 'number',
      new: 'number',
      matched: 'number',
      pending: 'number',
      ignored: 'number',
      skipped: 'number',
    },
    fileOnly: true,
    worker: true,
  },
  'import.started': {
    level: 'info',
    meaning:
      'An import is about to write to YNAB. With no import.completed after it, it did not end.',
    attrs: { creates: 'number', updates: 'number' },
  },
  'import.accepted': {
    level: 'info',
    meaning:
      'YNAB took these rows of an import (its ids), or was found to hold them (change: confirmed).',
    attrs: { change: 'text', ids: 'ids' },
    fileOnly: true,
  },
  'import.rows_failed': {
    level: 'warn',
    meaning:
      'Rows were not imported, all for the same reason. Written before the session is saved.',
    attrs: { rows: 'number', rowIds: 'text' },
  },
  'import.completed': {
    level: 'info',
    meaning: 'An import ended and its session file is saved.',
    attrs: {
      status: 'text',
      created: 'number',
      updated: 'number',
      duplicates: 'number',
      failed: 'number',
    },
  },
  'import.not_saved': {
    level: 'error',
    meaning: 'YNAB has, or may have, rows of an import that its session file does not show.',
    attrs: { created: 'number', updated: 'number', unanswered: 'boolean' },
  },
  'import.capture_unrecorded': {
    level: 'warn',
    meaning: 'A session could not note whether its ledger entries were saved.',
    attrs: {},
  },
  'reconcile.started': {
    level: 'info',
    meaning:
      "Rows of an account are about to be marked in YNAB. A commit's ids are left out: it can be thousands.",
    attrs: { change: 'text', rows: 'number', ids: 'ids' },
  },
  'reconcile.unverified': {
    level: 'warn',
    meaning: 'YNAB did not confirm every row of a change, so the account is read back.',
    attrs: { change: 'text' },
  },
  'reconcile.completed': {
    level: 'info',
    meaning: "Every row of a change is confirmed in YNAB. The app's own record is written next.",
    attrs: { change: 'text', rows: 'number' },
  },
  'reconcile.file_unusable': {
    level: 'warn',
    meaning: "An account's stored balance check or reconcile record is there but cannot be used.",
    attrs: { file: 'text', problem: 'text' },
  },
  'reconcile.lists_kept': {
    level: 'warn',
    meaning:
      'A balance check could not be compared with YNAB again: it is shown as stored, or as not compared when a sync saved it.',
    attrs: {},
  },
  'store.file_unusable': {
    level: 'error',
    meaning: "One of the app's own files could not be read or used, in whole or in part.",
    attrs: { file: 'text', problem: 'text', kept: 'text' },
    worker: true,
  },
  'store.snapshot_failed': {
    level: 'warn',
    meaning: 'The daily copy of a store could not be made before a write. The write went ahead.',
    attrs: { file: 'text' },
  },
  'session.file_skipped': {
    level: 'error',
    meaning: 'A review session is left out of every screen, because its file could not be used.',
    attrs: { problem: 'text' },
  },
  'session.retention_started': {
    level: 'info',
    meaning: 'Old finished sessions are about to be removed, as the retention setting asks.',
    attrs: { count: 'number', days: 'number' },
  },
  'session.retention_completed': {
    level: 'info',
    meaning: 'Old finished sessions were removed.',
    attrs: { count: 'number' },
  },
  'session.retention_passed_over': {
    level: 'warn',
    meaning: 'Retention left session files alone, because their name is not the id inside them.',
    attrs: { count: 'number' },
  },
  'session.retention_failed': {
    level: 'error',
    meaning: 'An old finished session, or all of them, could not be removed.',
    attrs: {},
  },
  'store.capture_failed': {
    level: 'error',
    meaning: 'What a finished review teaches the app was not saved to its store.',
    attrs: { store: 'text' },
  },
  'ynab.call': {
    level: 'info',
    meaning: 'YNAB answered a request. The path has its ids left out.',
    attrs: { method: 'text', path: 'text', status: 'number' },
    fileOnly: true,
    repeats: TRACED_REPEATS,
    worker: true,
  },
  'ynab.call_failed': {
    level: 'warn',
    meaning: 'A request to YNAB was refused, failed or was not answered.',
    attrs: { method: 'text', path: 'text', status: 'number', outcome: 'text', refusal: 'text' },
    repeats: TRACED_REPEATS,
    worker: true,
  },
  'ynab.rate_limited': {
    level: 'warn',
    meaning: 'YNAB asked the app to wait (429). The request is sent once more after the wait.',
    attrs: { method: 'text', path: 'text', waitMs: 'number' },
    worker: true,
  },
  'server.started': {
    level: 'info',
    meaning: 'The server started: what runs, on what, with which configuration.',
    attrs: {
      version: 'text',
      build: 'text',
      commit: 'id',
      builtAt: 'text',
      node: 'text',
      platform: 'text',
      pid: 'number',
      demo: 'boolean',
      budgetIdConfigured: 'boolean',
      configFiles: 'text',
    },
  },
  'server.stopped': {
    level: 'info',
    meaning: 'The server ended in the normal way.',
    attrs: { exitCode: 'number', uptimeMs: 'number' },
  },
  'server.previous_run_unclean': {
    level: 'warn',
    meaning:
      'The run before this one never wrote server.stopped: it crashed, was killed, or still runs.',
    attrs: { previousBootId: 'id', lastSeen: 'text', pid: 'number', pidInUse: 'boolean' },
  },
  'server.uncaught': {
    level: 'error',
    meaning: 'An error nothing caught reached the process. Next keeps the server running.',
    attrs: { origin: 'text' },
  },
  'server.start_refused': {
    level: 'error',
    meaning:
      'A demo server ended at once, because its folder or addresses are not those of a demo.',
    attrs: {},
  },
  'demo.started': {
    level: 'info',
    meaning: 'The server runs in demo mode, on invented data.',
    attrs: {},
  },
  'demo.network_report': {
    level: 'info',
    meaning: 'A demo server ended and had asked for no address off this machine.',
    attrs: {},
  },
  'demo.network_refused': {
    level: 'error',
    meaning: 'A demo server asked for an address off this machine, and the guard refused it.',
    attrs: { count: 'number' },
  },
  'config.value_ignored': {
    level: 'warn',
    meaning: 'A setting has a value the app cannot use, so another one is used.',
    attrs: { name: 'text' },
  },
  'config.file_open': {
    level: 'warn',
    meaning: 'A private file can be read by other users of this computer.',
    attrs: { file: 'text' },
  },
  'config.unusable': {
    level: 'error',
    meaning: 'A configuration file could not be used when the server started.',
    attrs: { file: 'text' },
  },
  'credentials.loaded': {
    level: 'info',
    meaning: 'The logins were read from 1Password, at start or from the credentials screen.',
    attrs: { bankItems: 'number' },
  },
  'credentials.load_failed': {
    level: 'error',
    meaning:
      'The logins could not be read from 1Password, at start or from the credentials screen.',
    attrs: { kind: 'text' },
  },
  'credentials.saved': {
    level: 'info',
    meaning: "A OneZero login's token or phone was saved to 1Password.",
    attrs: {},
  },
  'credentials.save_failed': {
    level: 'error',
    meaning: "A OneZero login's token or phone is in memory only: 1Password did not take it.",
    attrs: {},
  },
  'onezero.token_saved': {
    level: 'info',
    meaning: 'A phone code was accepted and its token is in use.',
    attrs: { reusable: 'boolean', persisted: 'boolean' },
  },
  'onezero.exchange_failed': {
    level: 'warn',
    meaning: 'The long-lived token could not be had, so a token good for one sync is used.',
    attrs: {},
  },
  'request.failed': {
    level: 'error',
    meaning: 'A page or a route failed outside its own error handling.',
    attrs: {
      method: 'text',
      route: 'text',
      routeType: 'text',
      renderSource: 'text',
      digest: 'text',
    },
  },
  'browser.error': {
    level: 'error',
    meaning: "An error nothing caught in the app's page. Its message is never sent.",
    attrs: { kind: 'text', name: 'text', page: 'text', frames: 'text' },
    repeats: TRACED_REPEATS,
  },
  'request.rejected': {
    level: 'warn',
    meaning:
      'A request was turned away before its route did anything: it named another host or came from another site.',
    attrs: { reason: 'text', method: 'text', by: 'text' },
    fileOnly: true,
  },
  'route.completed': {
    level: 'info',
    meaning: 'An API route did what it was asked to. Only for a request that changes something.',
    attrs: { method: 'text', route: 'text', status: 'number' },
    fileOnly: true,
    repeats: TRACED_REPEATS,
  },
  'route.refused': {
    level: 'warn',
    meaning: 'An API route refused a request on purpose (a 4xx); the error says why.',
    attrs: { method: 'text', route: 'text', status: 'number', reason: 'text' },
    repeats: TRACED_REPEATS,
  },
  'route.failed': {
    level: 'error',
    meaning: 'An API route could not do what it was asked to (a 5xx).',
    attrs: { method: 'text', route: 'text', status: 'number', reason: 'text' },
    repeats: TRACED_REPEATS,
  },
  'notification.failed': {
    level: 'warn',
    meaning: 'A notification could not be posted (to a browser tab or via osascript).',
    attrs: { kind: 'text' },
  },
} as const satisfies Record<string, EventInfo>;

export type LogEventName = keyof typeof LOG_EVENTS;

/** The events the sync worker may write (`worker: true`). */
export type WorkerEventName = {
  [E in LogEventName]: (typeof LOG_EVENTS)[E] extends { worker: true } ? E : never;
}[LogEventName];

type AttrValue<K extends AttrKind> = K extends 'number'
  ? number
  : K extends 'boolean'
    ? boolean
    : K extends 'ids'
      ? readonly string[]
      : string;

/** The attributes event `E` may carry; each is optional, and `undefined` is left out. */
export type AttrsOf<E extends LogEventName> = {
  readonly [A in keyof (typeof LOG_EVENTS)[E]['attrs']]?:
    | ((typeof LOG_EVENTS)[E]['attrs'][A] extends AttrKind
        ? AttrValue<(typeof LOG_EVENTS)[E]['attrs'][A]>
        : never)
    | undefined;
};

/** An event's catalogue entry, or undefined for a name it does not hold. */
export function eventInfo(event: string): EventInfo | undefined {
  return Object.hasOwn(LOG_EVENTS, event) ? LOG_EVENTS[event as LogEventName] : undefined;
}

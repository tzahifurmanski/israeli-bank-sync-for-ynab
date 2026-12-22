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
 * it, unless all of it is a known secret; a value of any other shape is treated as `text`.
 */
export type AttrKind = 'text' | 'id' | 'number' | 'boolean';

export interface EventInfo {
  /** The level it is always written at, or `caller` when the call names it. */
  readonly level: LogLevel | 'caller';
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
}

/** A bulk edit is one request a row, so this many can be the same but for their trace. */
const TRACED_REPEATS = 300;

export const LOG_EVENTS = {
  'log.message': {
    level: 'caller',
    meaning: 'A line from the old helper, logServer: its text is all there is.',
    attrs: {},
  },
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
  'worker.stderr': {
    level: 'info',
    meaning: "One line of the sync worker's error output, with its job id.",
    attrs: {},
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
  'config.unusable': {
    level: 'error',
    meaning: 'A configuration file could not be used when the server started.',
    attrs: { file: 'text' },
  },
  'credentials.loaded': {
    level: 'info',
    meaning: 'The credentials note was read at start.',
    attrs: { bankItems: 'number' },
  },
  'credentials.load_failed': {
    level: 'error',
    meaning: 'The credentials note could not be read at start.',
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
} as const satisfies Record<string, EventInfo>;

export type LogEventName = keyof typeof LOG_EVENTS;

type AttrValue<K extends AttrKind> = K extends 'number'
  ? number
  : K extends 'boolean'
    ? boolean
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

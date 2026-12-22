/**
 * Where the app's log file lives, relative to the project root (DECISIONS #125, #170).
 *
 * Pure constants, so the browser can name the file too: the sync screen and the credentials gate
 * tell the user where to look after a failure. The one writer is `./log-file.ts`.
 */

/** The log directory, relative to the project root. */
export const LOG_DIR_RELATIVE = 'data/logs';

/**
 * The live log file's name: one JSON record per line. Rotated copies are `<name>.1` (newest) …
 * `<name>.<n - 1>`. (Before DECISIONS #170 the log was text, in `ynab-sync.log`; those files are
 * neither read nor removed.)
 */
export const LOG_FILE_NAME = 'events.jsonl';

/** The live log file, relative to the project root: what the screens show. */
export const LOG_FILE_RELATIVE_PATH = `${LOG_DIR_RELATIVE}/${LOG_FILE_NAME}`;

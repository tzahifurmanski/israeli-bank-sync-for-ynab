/**
 * File I/O for the category-conventions rules: the gitignored `config/category-rules.json`.
 * The committed `config/category-rules.example.json` is a copy-me template and is never read
 * (DECISIONS #92).
 *
 * Split out of `category-rules.ts` on purpose: that module is imported by
 * `session-writer.ts`, which is webpack-bundled into the web app, so it must stay
 * free of `node:` builtins (same split as `sync-decisions.ts`/`sync-decisions-io.ts`).
 * The sync CLI loads the rules through THIS module, and the dashboard reads the file's state
 * through it (`readCategoryRulesFile`).
 *
 * Loader semantics mirror `provider-rules.ts`: a MISSING file means no conventions, but a
 * PRESENT-and-broken file (unreadable, bad JSON, against its schema, an invalid rule) fails
 * LOUDLY with a `ConfigFileError` naming the offending rule by position — silently ignoring a
 * corrupt rules file would silently disable the conventions.
 */
import path from 'node:path';
import {
  checkConfigDocument,
  ConfigFileError,
  isConfigFileError,
  readConfigFile,
  summarizeIssues,
} from './config-files.js';
import { validateCategoryRules, type CategoryRules } from './category-rules.js';
import { describeRuleError } from './rule-pattern.js';
import { StoreUnusableError, updateStoreFile, type Usable } from './store-file.js';

const LIVE_FILE = 'category-rules.json';

function getConfigDir(configDir?: string): string {
  return configDir ?? path.join(process.cwd(), 'config');
}

async function validateStoreDocument(parsed: unknown): Promise<Usable<CategoryRules>> {
  const { errors } = await checkConfigDocument('category-rules', parsed);
  if (errors.length > 0) {
    throw new ConfigFileError(
      'category-rules',
      `does not match config/category-rules.schema.json at ${summarizeIssues(errors)}`
    );
  }
  const doc = parsed as CategoryRules & Record<string, unknown>;
  const store: CategoryRules = {
    ...doc,
    rules: [...doc.rules],
  };
  try {
    validateCategoryRules(store);
  } catch (error) {
    throw new ConfigFileError('category-rules', describeRuleError('category-rules', error), {
      cause: error,
    });
  }
  return { ok: true, value: store };
}

/**
 * Read the live file and check it: the schema first, then every rule the engine compiles.
 * `missing` when there is no file; a `ConfigFileError` for any problem. `$schema` is dropped.
 */
export async function readCategoryRulesFile(
  configDir?: string
): Promise<{ status: 'missing' } | { status: 'ok'; rules: CategoryRules; warnings: string[] }> {
  const read = await readConfigFile(getConfigDir(configDir), 'category-rules');
  if (read.status === 'missing') return read;
  const store: CategoryRules = { rules: [...(read.doc as CategoryRules).rules] };
  try {
    validateCategoryRules(store);
  } catch (error) {
    throw new ConfigFileError('category-rules', describeRuleError('category-rules', error), {
      cause: error,
    });
  }
  return { status: 'ok', rules: store, warnings: read.warnings };
}

/**
 * Load the rules from the live file (`category-rules.json`), in its order; a missing file
 * means no conventions.
 */
export async function loadCategoryRules(configDir?: string): Promise<CategoryRules> {
  const read = await readCategoryRulesFile(configDir);
  return read.status === 'missing' ? { rules: [] } : read.rules;
}

/**
 * Change the live `config/category-rules.json`: load and validate it first, apply `update`,
 * validate the result against `config/category-rules.schema.json`, take the daily snapshot via
 * `updateStoreFile`, and write via `writeJsonAtomic`.
 *
 * Unlike the alias store, a broken `category-rules.json` is NEVER moved aside or
 * overwritten — `readConfigFile` / `validateCategoryRules` throws `ConfigFileError` naming
 * `config/category-rules.json` and leaves the file untouched.
 *
 * Callers serialize their own calls under `sharedWriteLock('category-rules')`
 * (`web/src/lib/category-rules-store.ts`).
 */
export async function updateCategoryRulesStore(
  update: (store: CategoryRules) => CategoryRules,
  configDir?: string,
  now: number = Date.now()
): Promise<CategoryRules> {
  const dir = getConfigDir(configDir);
  try {
    return await updateStoreFile(
      path.join(dir, LIVE_FILE),
      validateStoreDocument,
      (): CategoryRules => ({ rules: [] }),
      async (before) => {
        const after = update(before);
        if (after === before) return after;

        const { errors } = await checkConfigDocument('category-rules', after);
        if (errors.length > 0) {
          throw new ConfigFileError(
            'category-rules',
            `does not match config/category-rules.schema.json at ${summarizeIssues(errors)}`
          );
        }
        validateCategoryRules(after);
        return after;
      },
      now,
      { strict: true }
    );
  } catch (error) {
    if (isConfigFileError(error)) throw error;
    if (error instanceof StoreUnusableError) {
      throw new ConfigFileError('category-rules', error.reason, { cause: error });
    }
    throw new ConfigFileError('category-rules', 'could not be read', { cause: error });
  }
}

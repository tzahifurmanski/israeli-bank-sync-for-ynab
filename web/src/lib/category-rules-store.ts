/**
 * Web-side wrapper for the category-rules store (`config/category-rules.json`).
 *
 * Mirrors `payee-aliases-store.ts`: resolves the project-root `config/` dir and serializes
 * writes behind one process-wide lock (`sharedWriteLock('category-rules')`). Only the LIVE
 * file is read or changed; the committed example is a template no loader reads (DECISIONS #92).
 */
import path from 'path';
import { ApiError } from './api-errors';
import { getProjectRoot } from './project-root';
import { sharedWriteLock } from './write-lock';
import { upsertPayeeCategoryRule, type PayeeCategoryRuleInput } from '@sync/category-rules';
import { updateCategoryRulesStore } from '@sync/category-rules-io';
import { configFileName, isConfigFileError } from '@sync/config-files';

function getConfigDir(): string {
  return path.join(getProjectRoot(), 'config');
}

const withCategoryRulesLock = sharedWriteLock('category-rules');

/**
 * Add or update an exact-payee category rule in `config/category-rules.json` under the
 * process-wide lock. Returns the updated rules list.
 */
export async function addCategoryRule(input: PayeeCategoryRuleInput, now: number = Date.now()) {
  try {
    return await withCategoryRulesLock(() =>
      updateCategoryRulesStore(
        (store) => upsertPayeeCategoryRule(store, input),
        getConfigDir(),
        now
      )
    );
  } catch (error) {
    if (isConfigFileError(error)) {
      throw new ApiError(
        409,
        error.message,
        { file: configFileName('category-rules') },
        { logAs: 'config/category-rules.json is invalid', cause: error }
      );
    }
    throw error;
  }
}

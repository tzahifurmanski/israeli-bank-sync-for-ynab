import { readConfigFile, reportConfigFile, type ConfigFileReport } from '@sync/config-files';
import { readProviderRulesFile } from '@sync/provider-rules';
import { readCategoryRulesFile } from '@sync/category-rules-io';
import { getConfigDir } from './accounts-config';

/**
 * The state of the three optional live files, for the dashboard's notice (DECISIONS #122):
 * the provider rules and category conventions are judged exactly as the sync worker judges
 * them (schema, then every rule compiled), so a file the dashboard calls OK never fails a
 * sync. The payee aliases are judged by their schema, with the store's own leniency: a bad
 * entry is a warning, only an unusable file is invalid. Missing is fine and says what it
 * means. Read-only: nothing here writes or moves a file.
 */
export async function inspectOptionalConfigFiles(): Promise<ConfigFileReport[]> {
  const dir = getConfigDir();
  return Promise.all([
    reportConfigFile('provider-rules', () => readProviderRulesFile(dir)),
    reportConfigFile('category-rules', () => readCategoryRulesFile(dir)),
    reportConfigFile('payee-aliases', () => readConfigFile(dir, 'payee-aliases')),
  ]);
}

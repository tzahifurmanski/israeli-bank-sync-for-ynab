/**
 * The product's display name, in ONE place. Every user-visible string in code that
 * names the product reads it, so renaming the product is one edit here. `src/ci/product-name.test.ts`
 * fails when a source file spells the current name out instead of importing this, and lists the
 * identifier spellings (packages, variables, file names) that do not follow the display name.
 *
 * Pure and import-free, so web bundles and the worker can both take it.
 */
export const PRODUCT_NAME = 'Israeli Bank Sync for YNAB';

/**
 * One line saying what the product does, shown under the name. The name already says "for YNAB"
 * (the only form YNAB's API terms allow in an application's name), so the tagline does not repeat it.
 */
export const PRODUCT_TAGLINE =
  'Bank and card transactions, reviewed by you before they reach your budget';

/**
 * Where the source lives. It is the `repository` field of the root `package.json` without its
 * `git+` prefix and `.git` suffix; `src/ci/product-name.test.ts` holds the two equal.
 */
export const REPOSITORY_URL = 'https://github.com/tzahifurmanski/israeli-bank-sync-for-ynab';

/**
 * The non-affiliation sentence for YNAB, word for word as the README's Disclaimer opens (the
 * trademark wording matters, so it is not paraphrased). `product-name.test.ts` holds it equal to
 * the README.
 */
export const YNAB_NON_AFFILIATION =
  'This is an independent personal project. We are not affiliated, associated, or in any way officially connected with YNAB or any of its subsidiaries or affiliates. The official YNAB website can be found at https://www.ynab.com. The names YNAB and You Need A Budget, as well as related names, tradenames, marks, trademarks, emblems, and images are registered trademarks of YNAB.';

/** The short version for the banks and card companies. */
export const BANKS_NON_AFFILIATION =
  'Not affiliated with, endorsed by or supported by any bank or card company; their names say only what it works with.';

/** The licence and the warranty, in one line. */
export const LICENCE_NOTICE =
  'Free software under the AGPL-3.0-only licence, provided as is, with no warranty.';

/**
 * YNAB's Terms of Service, the page that asks for the notice below ("Third-Party Applications").
 */
export const YNAB_TERMS_URL = 'https://www.ynab.com/terms';

/**
 * The notice YNAB's Terms of Service ask every program that uses YNAB's API to show at least
 * once, and to have the user acknowledge before it works ("Third-Party Applications",
 * https://www.ynab.com/terms, last modified April 9, 2026; DECISIONS #158). Word for word as
 * YNAB wrote it, the missing word after "channels," included: it is their text, not ours to
 * correct. `src/ci/product-name.test.ts` pins it. Changing it changes its hash, so the app asks
 * again (`web/src/lib/ynab-acknowledgement.ts`).
 */
export const YNAB_THIRD_PARTY_ACKNOWLEDGEMENT =
  'Such OAuth Apps are not officially supported by YNAB in any way. Use of these OAuth Apps could introduce problems with YNAB, through its official support channels, will not be able to troubleshoot or fix. Please use at your own risk!';

/** One line above the notice, saying why the app shows it. */
export const YNAB_ACKNOWLEDGEMENT_CONTEXT =
  "YNAB's terms ask every program that uses its API to show this message once, and to have you acknowledge it.";

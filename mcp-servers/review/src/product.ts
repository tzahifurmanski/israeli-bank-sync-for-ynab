/**
 * The product's display name, as the review server's messages say it ("The Israeli Bank Sync for YNAB
 * app is not running at …").
 *
 * A COPY of `PRODUCT_NAME` in src/sync/product.ts: this workspace compiles with `rootDir: ./src`
 * and cannot import it. `src/ci/product-name.test.ts` holds the two equal and lets this file, and
 * only this file in the server, spell the name out (DECISIONS #131).
 */
export const PRODUCT_NAME = 'Israeli Bank Sync for YNAB';

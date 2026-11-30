/**
 * Currency units <-> YNAB milliunits (1000 = one shekel). The ONE lossy conversion in the
 * pipeline: `splits.ts`' exact-integer arithmetic and every match tier compare milliunits
 * produced here. Pure and import-free, so it reaches client bundles (alias in
 * `web/next.config.ts`).
 */

/**
 * Convert provider amount (currency units) to YNAB milliunits
 *
 * Half AWAY from zero: `Math.round` alone rounds half toward +∞, so −x.xxx5 and +x.xxx5 rounded
 * differently by sign. splits.ts' exact-integer arithmetic assumes this is the ONE lossy step.
 */
export function toMilliunits(amount: number): number {
  const m = Math.round(Math.abs(amount) * 1000);
  return amount < 0 && m !== 0 ? -m : m;
}

/**
 * Convert YNAB milliunits to currency units
 */
export function fromMilliunits(milliunits: number): number {
  return milliunits / 1000;
}

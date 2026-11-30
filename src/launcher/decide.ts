/**
 * Pure decision logic for `scripts/app.ts` (the `npm run app` single-command
 * launcher) — extracted so the "when do we rebuild" rule is unit-tested
 * without booting a real Next.js build. The filesystem walk that produces
 * these inputs (stat-ing `web/.next/BUILD_ID`, scanning source roots for the
 * newest mtime) lives in `./fs-scan.ts` (extracted from the script and
 * unit-tested there); the script itself is thin glue over both modules.
 */

export interface ShouldRebuildInput {
  /** `web/.next/BUILD_ID`'s mtime in ms, or `null` if the file doesn't exist (no prior build). */
  buildIdMtimeMs: number | null;
  /** Newest mtime (ms) found across the watched source roots. */
  newestSourceMtimeMs: number;
  /** True when `--build` was passed on the command line. */
  forceBuild: boolean;
}

export interface ShouldRebuildResult {
  rebuild: boolean;
  /** One-line human reason for rebuilding; `null` when `rebuild` is false. */
  reason: string | null;
}

/**
 * Decide whether `scripts/app.ts` should run `npm run build --workspace=web`
 * before starting the server. Checked in order:
 *   1. no prior build at all (`buildIdMtimeMs === null`) → "first build"
 *   2. `--build` was passed → "--build"
 *   3. the build is older than the newest source file → "sources changed"
 * Otherwise the existing build is fresh and is left alone. (Any production
 * build inlines the real bank-sync runner by default — `web/next.config.ts`'s
 * `env` block — so build flavor is no longer part of this decision.)
 */
export function shouldRebuild({
  buildIdMtimeMs,
  newestSourceMtimeMs,
  forceBuild,
}: ShouldRebuildInput): ShouldRebuildResult {
  if (buildIdMtimeMs === null) {
    return { rebuild: true, reason: 'first build' };
  }
  if (forceBuild) {
    return { rebuild: true, reason: '--build' };
  }
  if (buildIdMtimeMs < newestSourceMtimeMs) {
    return { rebuild: true, reason: 'sources changed' };
  }
  return { rebuild: false, reason: null };
}

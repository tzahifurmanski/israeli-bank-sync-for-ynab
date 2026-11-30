/**
 * Pure presentational helpers for the session card.
 *
 * Kept dependency-free in `src/sync` so the web session card, the
 * dashboard, and the multi-account view can all reuse them — and so
 * they are unit-testable with the existing Jest suite (`npm run test:sync`).
 *
 * The matching tile/token CSS classes (`mono-tile`, `pv-*`) live in
 * `web/src/app/globals.css` (the foundation styles).
 */

export interface ProviderTile {
  /** 2–3 letter monogram shown inside the tile. */
  mono: string;
  /** globals.css class that paints the tile gradient (e.g. "pv-onezero"). */
  cls: string;
}

/**
 * Canonical provider ids are the values written by
 * `src/sync/session-writer.ts` / `config/accounts.json`
 * (`max`, `isracard`, `amex`, `visaCal`, `oneZero`, `hapoalim`). Older session id
 * slugs (`isrcrd`, `vcal`, `onezr`, `hpoa`) are kept as aliases so historical
 * sessions never render a blank/wrong tile.
 */
const PROVIDER_TILES: Record<string, ProviderTile> = {
  max: { mono: 'MX', cls: 'pv-max' },
  isracard: { mono: 'IC', cls: 'pv-isracard' },
  visaCal: { mono: 'CAL', cls: 'pv-cal' },
  oneZero: { mono: 'OZ', cls: 'pv-onezero' },
  hapoalim: { mono: 'BH', cls: 'pv-hapoalim' },
  amex: { mono: 'AX', cls: 'pv-amex' },
  // legacy short aliases
  isrcrd: { mono: 'IC', cls: 'pv-isracard' },
  vcal: { mono: 'CAL', cls: 'pv-cal' },
  onezr: { mono: 'OZ', cls: 'pv-onezero' },
  hpoa: { mono: 'BH', cls: 'pv-hapoalim' },
};

/**
 * Fallback tile class for unknown providers. `pv-cal` exists in globals.css;
 * `pv-default` intentionally does NOT, so we reuse `pv-cal` (per the design
 * README) rather than emit a class that paints nothing.
 */
const FALLBACK_TILE_CLASS = 'pv-cal';

/**
 * Map a provider id to its monogram tile.
 *
 * Resolution order: exact key → case-insensitive key match (so `onezero` /
 * `OneZero` still resolve to the oneZero tile) → fallback (first two letters
 * uppercased on `pv-cal`). Never returns a blank tile.
 */
export function providerTile(provider: string): ProviderTile {
  const direct = PROVIDER_TILES[provider];
  if (direct) return direct;

  const lower = provider.toLowerCase();
  for (const [key, tile] of Object.entries(PROVIDER_TILES)) {
    if (key.toLowerCase() === lower) return tile;
  }

  const mono = provider.slice(0, 2).toUpperCase() || '??';
  return { mono, cls: FALLBACK_TILE_CLASS };
}

export type SessionCardStatusKind = 'imported' | 'closed' | 'ready' | 'review';

export interface SessionCardStatus {
  kind: SessionCardStatusKind;
  /** Human-readable badge label (already embeds the review count). */
  label: string;
}

/** Minimal shape the status derivation needs from a SessionSummary. */
export interface SessionStatusInput {
  status: string;
  stats: { new: number; pendingMatches: number };
}

/**
 * Derive the session card's status badge.
 *
 * Spec: `imported` → "Imported"; `closed` → "Closed" (the review was finished
 * with nothing imported); otherwise
 * `new + pendingMatches === 0` → "Ready to import"; else "{n} to review".
 * `partial` / `pending_review` fall through to the count-based branches, matching
 * current behaviour.
 */
export function sessionCardStatus(input: SessionStatusInput): SessionCardStatus {
  if (input.status === 'imported') {
    return { kind: 'imported', label: 'Imported' };
  }

  if (input.status === 'closed') {
    return { kind: 'closed', label: 'Closed' };
  }

  const toReview = input.stats.new + input.stats.pendingMatches;
  if (toReview === 0) {
    return { kind: 'ready', label: 'Ready to import' };
  }

  return { kind: 'review', label: `${toReview} to review` };
}

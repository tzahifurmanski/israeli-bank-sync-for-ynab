import { cn } from '@/lib/utils';
import type { ProviderKey } from '@sync/dashboard-view';

export type { ProviderKey };

/**
 * Provider presentation for the dashboard / sync screens: normalized
 * `ProviderKey` → UI label + monogram + gradient class (`mono-tile` / `pv-*`
 * live in globals.css). Single source so dashboard.tsx and sync-progress.tsx
 * (and the review) share one map.
 *
 * NOTE: this NORMALIZED-key map (with a label) is intentionally distinct from
 * `providerTile(rawProvider)` in `src/sync/session-card-view.ts`, which maps RAW
 * provider strings (+ legacy slugs, no label) for the session cards. Different
 * layers: session JSON carries raw providers; the dashboard view-model
 * normalizes to `ProviderKey` first. See session-card-view.ts for the rationale.
 */
export const PROVIDERS: Record<ProviderKey, { label: string; mono: string; cls: string }> = {
  hapoalim: { label: 'Bank Hapoalim', mono: 'BH', cls: 'pv-hapoalim' },
  onezero: { label: 'One Zero', mono: 'OZ', cls: 'pv-onezero' },
  max: { label: 'Max', mono: 'MX', cls: 'pv-max' },
  cal: { label: 'Visa Cal', mono: 'CAL', cls: 'pv-cal' },
  isracard: { label: 'Isracard', mono: 'IC', cls: 'pv-isracard' },
  amex: { label: 'Amex', mono: 'AX', cls: 'pv-amex' },
};

export function MonoTile({ provider, size = 42 }: { provider: ProviderKey; size?: number }) {
  const p = PROVIDERS[provider];
  return (
    <div
      className={cn('mono-tile shrink-0', p.cls)}
      style={{ width: size, height: size, fontSize: size * 0.36 }}
    >
      {p.mono}
    </div>
  );
}

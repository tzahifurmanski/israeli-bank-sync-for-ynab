/**
 * Shared seed data (simplify pass) — plain `SeedTransactionInput` constants for the
 * `s.ynab.seed(...)` rows that were byte-identical copies across multiple scenario files.
 *
 * No logic here: `FakeYnab#seed` copies each field onto a fresh `Transaction` object, so sharing
 * one constant across scenarios (rather than each file hand-writing its own copy) is safe — no
 * scenario's `sync()` can mutate another scenario's fixture. Deliberately NOT a builder/factory:
 * these two rows are used completely unmodified everywhere they appear (unlike the פרטנר rows,
 * which legitimately vary per scenario and stay inline).
 */
import type { SeedTransactionInput } from './fake-ynab';

/** Super-Pharm history (`fresh-sync-import`, `payee-alias`, `dashboard`) — gives Super-Pharm a
 *  learned category (`cat-pharmacy`) via `buildPayeeCategoryMap`. */
export const SEED_SUPERPHARM_HISTORY: SeedTransactionInput = {
  id: 'hist-1',
  account_id: 'aa000001-0000-4000-8000-000000000001',
  date: '2026-04-02',
  amount: -50000,
  payee_name: 'Super-Pharm',
  category_id: 'cat-pharmacy',
  category_name: '🩺 Medical',
  cleared: 'cleared',
  import_id: 'ys:max:hist-1',
};

/** The monthly Hapoalim → Max transfer placeholder (`transfer-placeholder`, `dashboard`) — a
 *  scheduled-occurrence id with an ESTIMATED amount, claimed by the transfer-placeholder
 *  matcher tier. */
export const SEED_POALIM_PLACEHOLDER: SeedTransactionInput = {
  id: 'sched-1_2026-05-10',
  account_id: 'aa000003-0000-4000-8000-000000000003',
  date: '2026-05-10',
  amount: -3000000,
  payee_name: 'Transfer : Max - 7101 (A)',
  cleared: 'uncleared',
  import_id: null,
  transfer_account_id: 'aa000001-0000-4000-8000-000000000001',
};

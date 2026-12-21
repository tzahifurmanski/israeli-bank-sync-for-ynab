import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import Ajv, { type AnySchema } from 'ajv';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSyncJob, type SyncJobDeps } from '../sync/sync-cli-core.js';
import { loadProviderRules } from '../sync/provider-rules.js';
import { loadCategoryRules } from '../sync/category-rules-io.js';
import { loadAliasStore } from '../sync/payee-aliases.js';
import { loadDecisionLookup } from '../sync/sync-decisions-io.js';
import { checkRuleTargets } from '../sync/rule-target-check.js';
import { writeSyncSession } from '../sync/session-writer.js';
import { addDaysYmd, israelYmd } from '../sync/calendar.js';
import { demoCredentialBundle, DEMO_LOGINS } from '../sync/demo-mode.js';
import type { SyncEvent } from '../sync/sync-events.js';
import type { SyncSession } from '../sync/types.js';
import { readConfigJson } from '../sync/test-support/config-files.js';
import { accountInput, jobSpec } from '../sync/test-support/index.js';
import {
  DEMO_ACCOUNTS,
  DEMO_BANK_ROWS,
  DEMO_CATEGORY_RULES,
  DEMO_PAYEE_ALIASES,
  DEMO_PROVIDER_RULES,
  DEMO_RECONCILE_OFF_ACCOUNT,
  DEMO_YNAB_TRANSACTIONS,
  type DemoRowKind,
} from './demo-dataset.js';
import { checkWindowStart } from '../sync/reconcile-check-io.js';
import { BALANCE_BASIS } from '../sync/provider-balance.js';
import { isSyncProvider, type SyncProvider } from '../sync/sync-providers.js';
import { DemoBank } from './demo-bank.js';
import { createDemoYnabModel, demoBudget } from './demo-ynab.js';
import { createDemoRoot, demoAccountsConfig } from './demo-root.js';

/**
 * The demo dataset (DECISIONS #129), proved by running it through the REAL sync pipeline:
 * `runSyncJob` with the demo bank, the demo budget in the shared YNAB model, and the app's own
 * loaders reading the live config files the launcher writes. Every engineered row type is
 * asserted on the session FILE the worker wrote, never on the fixture. The dataset's own rules
 * (invented values only, dates inside a one-month sync, schema-valid config) are checked too.
 */

const NOW = Date.parse('2026-06-15T09:00:00.000Z');
const TODAY = israelYmd(NOW);

const ajv = new Ajv({ strict: true, allErrors: true });
const validatorFor = (schema: string) => ajv.compile(readConfigJson(schema) as AnySchema);

describe('the dataset is invented and well formed', () => {
  it('uses only the documented card numbers 7101–7109', () => {
    const numbers = DEMO_ACCOUNTS.flatMap((a) => [a.name, a.sync?.accountNumber ?? '']).join(' ');
    for (const digits of numbers.match(/\d{4}/g) ?? []) {
      expect(Number(digits)).toBeGreaterThanOrEqual(7101);
      expect(Number(digits)).toBeLessThanOrEqual(7109);
    }
  });

  it('names people only by the pseudonyms', () => {
    const owners = new Set(DEMO_ACCOUNTS.flatMap((a) => (a.sync ? [a.sync.owner] : [])));
    expect([...owners].sort()).toEqual(['Alex', 'Sam', 'Shared']);
  });

  it('keeps every bank row inside a one-month sync and history well before it', () => {
    const rows = Object.values(DEMO_BANK_ROWS).flat();
    expect(rows.every((r) => r.daysAgo >= 1 && r.daysAgo <= 25)).toBe(true);
    const history = DEMO_YNAB_TRANSACTIONS.filter((t) => t.id.startsWith('h-'));
    expect(history.every((t) => t.daysAgo >= 35)).toBe(true);
  });

  it('gives every bank row a unique reference', () => {
    const ids = Object.values(DEMO_BANK_ROWS)
      .flat()
      .map((r) => r.identifier);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('lists no cleared YNAB row in a synced account’s check window that its bank does not list, bar the off card’s one', async () => {
    const { transactions } = await createDemoYnabModel(TODAY).getTransactions('b');
    for (const account of DEMO_ACCOUNTS.filter((a) => a.sync)) {
      const rows = transactions.filter((t) => t.account_id === account.id);
      const reconciled = rows.filter((t) => t.cleared === 'reconciled').map((t) => t.date);
      const start = checkWindowStart({
        jobStart: addDaysYmd(TODAY, -365),
        today: TODAY,
        lastReconciledAt: null,
        newestReconciledDate:
          reconciled.length > 0 ? reconciled.reduce((a, b) => (a > b ? a : b)) : null,
      });
      const atBank = new Set(
        (DEMO_BANK_ROWS[account.key] ?? []).map(
          (r) => `${addDaysYmd(TODAY, -r.daysAgo)}|${Math.round(r.amount * 1000)}`
        )
      );
      const unlisted = rows
        // A card payment is a transfer from the bank account: the card's own bank does not list it.
        .filter((t) => t.cleared === 'cleared' && t.date >= start && t.transfer_account_id === null)
        .filter((t) => !atBank.has(`${t.date}|${t.amount}`))
        .map((t) => t.id);
      expect(unlisted).toEqual(account.key === DEMO_RECONCILE_OFF_ACCOUNT ? ['extra-cleared'] : []);
    }
  });

  it('puts the off card on a provider that is not checked by a bill, so its extra row shows', () => {
    const provider = DEMO_ACCOUNTS.find((a) => a.key === DEMO_RECONCILE_OFF_ACCOUNT)?.sync
      ?.provider;
    expect(provider).toBeDefined();
    expect(isSyncProvider(provider ?? '')).toBe(true);
    expect(BALANCE_BASIS[provider as SyncProvider]).not.toBe('bill');
  });

  it('balances every split', () => {
    for (const tx of DEMO_YNAB_TRANSACTIONS.filter((t) => t.splits)) {
      const total = (tx.splits ?? []).reduce((sum, line) => sum + line.amount, 0);
      expect(Math.round(total * 100)).toBe(Math.round(tx.amount * 100));
    }
  });

  it('maps every synced account to a demo login', () => {
    const logins = new Set(DEMO_LOGINS.map((l) => `${l.provider}/${l.itemName}`));
    for (const a of DEMO_ACCOUNTS.filter((x) => x.sync)) {
      expect(logins.has(`${a.sync?.provider}/${a.sync?.itemName}`)).toBe(true);
    }
  });

  it('resolves every rule target through the target index, byte for byte, to an open account', () => {
    // The same lookup the worker runs (`lookupTarget` on `indexAccounts`, DECISIONS #126).
    const report = checkRuleTargets(DEMO_PROVIDER_RULES, demoBudget().accounts);
    expect(report.entries.map((e) => [e.group, e.targetAccount, e.status])).toEqual([
      ['transferRules', 'Savings (OZ)', 'resolved'],
      ['cardTransferRules', 'Visa Cal - 7101 (Alex)', 'resolved'],
    ]);
    expect(report.ok).toBe(true);
  });

  it.each([
    ['accounts.schema.json', () => demoAccountsConfig()],
    ['provider-rules.schema.json', () => DEMO_PROVIDER_RULES],
    ['category-rules.schema.json', () => DEMO_CATEGORY_RULES],
    ['payee-aliases.schema.json', () => ({ aliases: DEMO_PAYEE_ALIASES })],
  ])('writes config that %s accepts', (schema, doc) => {
    const validate = validatorFor(schema);
    const ok = validate(doc());
    expect({ ok, errors: validate.errors }).toEqual({ ok: true, errors: null });
  });
});

describe('the real pipeline over the demo data', () => {
  let parent: string;
  let root: string;
  let events: SyncEvent[];
  let sessions: Map<string, SyncSession>;
  const sleeps: number[] = [];

  /** Where the account's bank row with this description landed in its session. */
  const where = (
    key: string,
    description: string
  ): { kind: 'new' | 'pending' | 'skipped' | 'absent'; row?: Record<string, unknown> } => {
    const account = DEMO_ACCOUNTS.find((a) => a.key === key);
    const session = sessions.get(account?.id ?? '');
    if (!session) throw new Error(`no session for ${key}`);
    const fresh = session.newTransactions.find((r) => r.provider.description === description);
    if (fresh) return { kind: 'new', row: fresh as unknown as Record<string, unknown> };
    const pending = session.pendingUpdates.find((r) => r.provider.description === description);
    if (pending) return { kind: 'pending', row: pending as unknown as Record<string, unknown> };
    const skipped = session.skippedTransactions.find(
      (s) => s.transaction.description === description
    );
    if (skipped) return { kind: 'skipped', row: { ...skipped } };
    return { kind: 'absent' };
  };

  beforeAll(async () => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-dataset-'));
    root = await createDemoRoot({
      checkoutRoot: process.cwd(),
      ynabBaseUrl: 'http://127.0.0.1:9',
      parent,
    });
    const ynab = createDemoYnabModel(TODAY);
    const bank = new DemoBank({
      now: () => NOW,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    const config = path.join(root, 'config');
    const data = path.join(root, 'data');
    const accounts = DEMO_ACCOUNTS.flatMap((a) =>
      a.sync
        ? [
            accountInput({
              ynabAccountId: a.id,
              ynabAccountName: a.name,
              provider: a.sync.provider,
              itemName: a.sync.itemName,
              ...(a.sync.kind === 'card' ? { providerAccountNumber: a.sync.accountNumber } : {}),
              startDate: addDaysYmd(TODAY, -30),
            }),
          ]
        : []
    );
    const deps: SyncJobDeps = {
      ynab,
      scraperFor: () => bank,
      loadProviderRules: () => loadProviderRules(config),
      loadCategoryRules: () => loadCategoryRules(config),
      loadAliasStore: () => loadAliasStore(config),
      loadDecisionLookup: () => loadDecisionLookup(data),
      loadLoginOutcomes: () => Promise.resolve(new Map()),
      writeSession: (s, dir) => writeSyncSession(s, dir),
      logDiag: () => undefined,
      sleep: () => Promise.resolve(),
      now: () => NOW,
      isCancelled: () => false,
    };
    events = [];
    await runSyncJob(
      jobSpec({
        sessionsDir: path.join(data, 'sessions'),
        historySinceDate: addDaysYmd(TODAY, -540),
        staggerMs: 6000,
        accounts,
        credentials: { ynabAccessToken: 'x', banks: {} },
      }),
      deps,
      (e) => events.push(e)
    );
    sessions = new Map();
    for (const file of fs.readdirSync(path.join(data, 'sessions'))) {
      const s = JSON.parse(
        fs.readFileSync(path.join(data, 'sessions', file), 'utf8')
      ) as SyncSession;
      sessions.set(s.ynabAccountId, s);
    }
  });

  afterAll(() => {
    fs.rmSync(parent, { recursive: true, force: true });
  });

  it('syncs every account and writes one session each, with the demo bank’s timings', () => {
    expect(events.filter((e) => e.type === 'account-error')).toEqual([]);
    expect(events.filter((e) => e.type === 'account-done')).toHaveLength(8);
    expect(sessions.size).toBe(8);
    expect(sleeps.length).toBeGreaterThan(0);
  });

  it('shares one sign-in between the two cards on one login, and pauses before the second Max login', () => {
    const waiting = events.filter((e) => e.type === 'waiting').map((e) => e.accountId);
    expect(waiting).toEqual([DEMO_ACCOUNTS.find((a) => a.key === 'max7104')?.id]);
  });

  it('syncs one Amex card, a provider of its own on the dashboard and the only sign-in on its bank lane', () => {
    const amex = DEMO_ACCOUNTS.filter((a) => a.sync?.provider === 'amex');
    expect(amex.map((a) => [a.key, a.name, a.sync?.kind])).toEqual([
      ['amex7105', 'Amex - 7105 (Sam)', 'card'],
      ['amex7107', 'Amex - 7107 (Sam)', 'card'],
    ]);
    expect(sessions.get(amex[0]?.id ?? '')?.provider).toBe('amex');
  });

  const cases: Array<[DemoRowKind, string, string, (w: ReturnType<typeof where>) => void]> = [
    [
      'income',
      'checking',
      'משכורת - מעסיק',
      (w) => {
        expect(w.kind).toBe('new');
        expect(w.row).toMatchObject({
          payeeName: 'מעסיק',
          categoryName: 'Inflow: Ready to Assign',
        });
      },
    ],
    [
      'income-only-blocked',
      'checking',
      'מעסיק - החזר מקדמה',
      (w) => {
        expect(w.kind).toBe('new');
        // Same payee, money going out: Ready to Assign is never offered on an expense.
        expect(w.row).toMatchObject({ payeeName: 'מעסיק', categoryId: null });
      },
    ],
    [
      'pending-update-amount',
      'checking',
      'Electric Co',
      (w) => {
        expect(w.kind).toBe('pending');
        expect(w.row).toMatchObject({
          ynabTransaction: { id: 'pending-power', amount: -310000 },
          provider: { amount: -312.45 },
        });
      },
    ],
    [
      'already-in-ynab',
      'checking',
      'CellNet',
      (w) => {
        expect(w.kind).toBe('absent');
      },
    ],
    [
      'transfer',
      'checking',
      'העברה לחיסכון',
      (w) => {
        expect(w.kind).toBe('new');
        expect(w.row).toMatchObject({
          transferAccountName: 'Savings (OZ)',
          payeeName: 'Transfer : Savings (OZ)',
          categoryId: null,
        });
      },
    ],
    [
      'card-payment',
      'checking',
      'חיוב כרטיס ויזה כאל',
      (w) => {
        expect(w.kind).toBe('new');
        expect(w.row).toMatchObject({ transferAccountName: 'Visa Cal - 7101 (Alex)' });
      },
    ],
    [
      'history',
      'checking',
      'FiberLink',
      (w) => {
        expect(w.row).toMatchObject({
          payeeName: 'FiberLink',
          categoryName: '📡 Internet',
          categorySuggestion: { source: 'payee_history' },
        });
      },
    ],
    [
      'location-suffix',
      'cal7101',
      'סופר השכונה באר שבע',
      (w) => {
        expect(w.row).toMatchObject({ payeeName: 'סופר השכונה', categoryName: '🛒 Groceries' });
      },
    ],
    [
      'split-suggestion',
      'cal7101',
      'מגה בית אילת',
      (w) => {
        expect(w.row).toMatchObject({
          payeeName: 'מגה בית',
          categoryId: null,
          splitSuggestion: {
            lines: [
              { categoryId: 'cat-household', amount: -300000 },
              { categoryId: 'cat-groceries', amount: -180000 },
            ],
          },
        });
        // The suggestion already balances the row, so accepting it is one click in the demo.
        const lines = (w.row?.splitSuggestion as { lines: Array<{ amount: number }> }).lines;
        expect(lines.reduce((n, l) => n + l.amount, 0)).toBe(
          Math.round((w.row?.provider as { amount: number }).amount * 1000)
        );
      },
    ],
    [
      'learned-alias',
      'cal7101',
      'ח.ל.ב שירותי מזון בע"מ',
      (w) => {
        expect(w.row).toMatchObject({
          payeeName: 'Harbor Pizza',
          categoryName: '🍕 Dining Out',
          categorySuggestion: { reason: 'Learned alias → "Harbor Pizza"' },
        });
      },
    ],
    [
      'category-rule',
      'cal7102',
      'חניון העירייה רמלה',
      (w) => {
        expect(w.row).toMatchObject({
          categoryName: '🅿️ Parking',
          categorySuggestion: { source: 'rule' },
        });
      },
    ],
    [
      'refund',
      'max7103',
      'אופנת הים זיכוי',
      (w) => {
        expect(w.row).toMatchObject({
          payeeName: 'אופנת הים',
          categoryName: '👕 Clothing / Shoes',
        });
        expect((w.row?.provider as { amount: number }).amount).toBeGreaterThan(0);
      },
    ],
    [
      'skipped',
      'max7103',
      'דמי כרטיס',
      (w) => {
        expect(w.kind).toBe('skipped');
        expect(w.row).toMatchObject({ reason: 'Card fee - zero amount' });
      },
    ],
    [
      'uncategorized',
      'max7104',
      'צעצועי ירח קריית שמונה',
      (w) => {
        expect(w.kind).toBe('new');
        expect(w.row).toMatchObject({ categoryId: null, splitSuggestion: null });
      },
    ],
    [
      'history',
      'amex7105',
      'חנות המתנות',
      (w) => {
        expect(w.kind).toBe('new');
        expect(w.row).toMatchObject({
          payeeName: 'חנות המתנות',
          categoryName: '🎁 Gifts',
          categorySuggestion: { source: 'payee_history' },
        });
      },
    ],
    [
      'category-rule',
      'amex7105',
      'חניון הנמל',
      (w) => {
        expect(w.kind).toBe('new');
        expect(w.row).toMatchObject({
          categoryName: '🅿️ Parking',
          categorySuggestion: { source: 'rule' },
        });
      },
    ],
    [
      'pending-update-date',
      'max7104',
      'בית מרקחת הגליל נהריה',
      (w) => {
        expect(w.kind).toBe('pending');
        expect(w.row).toMatchObject({
          ynabTransaction: { id: 'pending-pharmacy', date: addDaysYmd(TODAY, -6) },
          provider: { date: addDaysYmd(TODAY, -5) },
        });
      },
    ],
  ];

  it.each(cases)('shows %s (%s: %s) in the written session', (_kind, key, description, check) => {
    check(where(key, description));
  });

  it('covers every row kind the dataset declares', () => {
    const declared = new Set(
      Object.values(DEMO_BANK_ROWS)
        .flat()
        .map((r) => r.shows)
    );
    expect([...declared].sort()).toEqual([...new Set(cases.map(([kind]) => kind))].sort());
  });

  it('never offers a hidden, deleted or income-only category on an expense', () => {
    const offered = [...sessions.values()].flatMap((s) =>
      s.categories.flatMap((g) => g.categories.map((c) => c.name))
    );
    expect(offered).not.toContain('📼 Old Subscriptions');
    expect(offered).not.toContain('Retired Bill');
    expect(offered).not.toContain('🗄 Archived');
    const expenses = [...sessions.values()].flatMap((s) =>
      s.newTransactions.filter((r) => r.provider.amount < 0)
    );
    expect(expenses.some((r) => r.categoryName === 'Inflow: Ready to Assign')).toBe(false);
  });

  it('builds the demo credential bundle for exactly the logins the accounts use', () => {
    const used = new Set(DEMO_ACCOUNTS.flatMap((a) => (a.sync ? [a.sync.itemName] : [])));
    expect(Object.keys(demoCredentialBundle().banks).sort()).toEqual([...used].sort());
  });
});

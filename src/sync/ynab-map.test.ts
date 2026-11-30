import { mapYnabTransactions, mapCategories, mapPayees } from './ynab-map.js';

describe('mapYnabTransactions', () => {
  it('drops deleted transactions and maps fields to YnabTransaction', () => {
    const out = mapYnabTransactions([
      {
        id: 't1',
        date: '2026-05-10',
        amount: -100000,
        payee_name: 'Cafe',
        memo: 'm',
        import_id: 'ys:max:1',
        category_id: 'c1',
        category_name: 'Dining',
        cleared: 'cleared',
        deleted: false,
      },
      {
        id: 't2',
        date: '2026-05-11',
        amount: -1,
        payee_name: null,
        memo: null,
        import_id: null,
        deleted: true,
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({
      id: 't1',
      date: '2026-05-10',
      amount: -100000,
      payee_name: 'Cafe',
      memo: 'm',
      import_id: 'ys:max:1',
      category_id: 'c1',
      category_name: 'Dining',
      cleared: 'cleared',
    });
  });

  it('normalizes missing category fields to null', () => {
    const [tx] = mapYnabTransactions([
      { id: 't', date: '2026-05-10', amount: -1, payee_name: 'X', memo: null, import_id: null },
    ]);
    expect(tx?.category_id).toBeNull();
    expect(tx?.category_name).toBeNull();
  });

  it('carries subtransactions through for a split transaction', () => {
    const out = mapYnabTransactions([
      {
        id: 'split1',
        date: '2026-05-10',
        amount: -100000,
        payee_name: 'Landlord',
        memo: null,
        import_id: null,
        subtransactions: [
          {
            id: 'sub1',
            amount: -60000,
            memo: 'Rent portion',
            payee_name: 'Landlord',
            category_id: 'c-rent',
            category_name: 'Rent',
            transfer_account_id: null,
          },
          {
            id: 'sub2',
            amount: -40000,
            memo: 'Parking portion',
            payee_name: 'Landlord',
            category_id: 'c-parking',
            category_name: 'Parking',
            transfer_account_id: null,
          },
        ],
      },
    ]);
    expect(out[0]?.subtransactions).toEqual([
      {
        id: 'sub1',
        amount: -60000,
        memo: 'Rent portion',
        payee_name: 'Landlord',
        category_id: 'c-rent',
        category_name: 'Rent',
        transfer_account_id: null,
      },
      {
        id: 'sub2',
        amount: -40000,
        memo: 'Parking portion',
        payee_name: 'Landlord',
        category_id: 'c-parking',
        category_name: 'Parking',
        transfer_account_id: null,
      },
    ]);
  });

  it('omits the subtransactions key entirely for a non-split transaction', () => {
    const out = mapYnabTransactions([
      { id: 't', date: '2026-05-10', amount: -1, payee_name: 'X', memo: null, import_id: null },
    ]);
    expect('subtransactions' in out[0]!).toBe(false);
  });

  it('drops deleted subtransactions', () => {
    const out = mapYnabTransactions([
      {
        id: 'split2',
        date: '2026-05-10',
        amount: -100000,
        payee_name: 'Landlord',
        memo: null,
        import_id: null,
        subtransactions: [
          {
            id: 'sub1',
            amount: -50000,
            memo: null,
            payee_name: null,
            category_id: 'c1',
            category_name: 'Cat1',
            transfer_account_id: null,
          },
          {
            id: 'sub2',
            amount: -20000,
            memo: null,
            payee_name: null,
            category_id: 'c2',
            category_name: 'Cat2',
            transfer_account_id: null,
            deleted: true,
          },
          {
            id: 'sub3',
            amount: -30000,
            memo: null,
            payee_name: null,
            category_id: 'c3',
            category_name: 'Cat3',
            transfer_account_id: null,
          },
        ],
      },
    ]);
    expect(out[0]?.subtransactions).toHaveLength(2);
    expect(out[0]?.subtransactions?.map((s) => s.id)).toEqual(['sub1', 'sub3']);
  });

  it('omits the key when every subtransaction is deleted', () => {
    const out = mapYnabTransactions([
      {
        id: 'split3',
        date: '2026-05-10',
        amount: -100000,
        payee_name: 'Landlord',
        memo: null,
        import_id: null,
        subtransactions: [
          {
            id: 'sub1',
            amount: -100000,
            memo: null,
            payee_name: null,
            category_id: 'c1',
            category_name: 'Cat1',
            transfer_account_id: null,
            deleted: true,
          },
        ],
      },
    ]);
    expect('subtransactions' in out[0]!).toBe(false);
  });

  it('omits the key for an explicit empty subtransactions array', () => {
    const out = mapYnabTransactions([
      {
        id: 't',
        date: '2026-05-10',
        amount: -1,
        payee_name: 'X',
        memo: null,
        import_id: null,
        subtransactions: [],
      },
    ]);
    expect('subtransactions' in out[0]!).toBe(false);
  });

  it('carries transfer_account_id through when present', () => {
    const out = mapYnabTransactions([
      {
        id: 't1',
        date: '2026-05-10',
        amount: -100000,
        payee_name: null,
        memo: null,
        import_id: 'ys:oneZero:1',
        transfer_account_id: 'acct-savings',
      },
    ]);
    expect(out[0]?.transfer_account_id).toBe('acct-savings');
  });

  it('omits the transfer_account_id key for a non-transfer', () => {
    const out = mapYnabTransactions([
      { id: 't', date: '2026-05-10', amount: -1, payee_name: 'X', memo: null, import_id: null },
    ]);
    expect('transfer_account_id' in out[0]!).toBe(false);
  });

  it('omits the transfer_account_id key when the raw value is explicitly null', () => {
    const out = mapYnabTransactions([
      {
        id: 't',
        date: '2026-05-10',
        amount: -1,
        payee_name: 'X',
        memo: null,
        import_id: null,
        transfer_account_id: null,
      },
    ]);
    expect('transfer_account_id' in out[0]!).toBe(false);
  });

  it('carries matched_transaction_id through when YNAB merged an import into the row', () => {
    const out = mapYnabTransactions([
      {
        id: 'sched_2026-09-27',
        date: '2026-09-27',
        amount: -95000,
        payee_name: 'שירות סטרימינג',
        memo: null,
        import_id: null,
        matched_transaction_id: 'hidden-import',
      },
    ]);
    expect(out[0]?.matched_transaction_id).toBe('hidden-import');
  });

  it('omits the matched_transaction_id key when the raw value is null', () => {
    const out = mapYnabTransactions([
      {
        id: 't',
        date: '2026-05-10',
        amount: -1,
        payee_name: 'X',
        memo: null,
        import_id: null,
        matched_transaction_id: null,
      },
    ]);
    expect('matched_transaction_id' in out[0]!).toBe(false);
  });

  it('still filters deleted parent transactions even when they carry subtransactions', () => {
    const out = mapYnabTransactions([
      {
        id: 'split4',
        date: '2026-05-10',
        amount: -100000,
        payee_name: 'Landlord',
        memo: null,
        import_id: null,
        deleted: true,
        subtransactions: [
          {
            id: 'sub1',
            amount: -100000,
            memo: null,
            payee_name: null,
            category_id: 'c1',
            category_name: 'Cat1',
            transfer_account_id: null,
          },
        ],
      },
    ]);
    expect(out).toHaveLength(0);
  });
});

describe('mapCategories', () => {
  it('drops hidden/deleted groups + categories, builds fullName, and drops empty groups', () => {
    const out = mapCategories([
      {
        id: 'g1',
        name: 'Food',
        categories: [
          { id: 'c1', name: 'Groceries' },
          { id: 'c2', name: 'HiddenCat', hidden: true },
        ],
      },
      { id: 'g2', name: 'HiddenGroup', hidden: true, categories: [{ id: 'c3', name: 'X' }] },
      { id: 'g3', name: 'AllHidden', categories: [{ id: 'c4', name: 'Y', deleted: true }] },
    ]);
    expect(out).toEqual([
      {
        groupName: 'Food',
        groupId: 'g1',
        categories: [{ id: 'c1', name: 'Groceries', fullName: 'Food / Groceries' }],
      },
    ]);
  });

  it("drops YNAB's unassignable internals but keeps Inflow: Ready to Assign", () => {
    const out = mapCategories([
      {
        id: 'internal',
        name: 'Internal Master Category',
        categories: [
          { id: 'rta', name: 'Inflow: Ready to Assign' },
          { id: 'deferred', name: 'Deferred Income SubCategory' },
          { id: 'uncat', name: 'Uncategorized' },
        ],
      },
    ]);

    expect(out).toEqual([
      {
        groupName: 'Internal Master Category',
        groupId: 'internal',
        categories: [
          {
            id: 'rta',
            name: 'Inflow: Ready to Assign',
            fullName: 'Internal Master Category / Inflow: Ready to Assign',
          },
        ],
      },
    ]);
  });
});

describe('mapPayees', () => {
  it('drops deleted + transfer payees and returns names', () => {
    expect(
      mapPayees([
        { name: 'Cafe' },
        { name: 'Deleted Payee', deleted: true },
        { name: 'Transfer : Savings', transfer_account_id: 'acct-x' },
        { name: 'Shufersal' },
      ])
    ).toEqual(['Cafe', 'Shufersal']);
  });

  it('drops a fake external payee named like a transfer even with no transfer_account_id', () => {
    expect(
      mapPayees([
        { name: 'Cafe' },
        { name: 'Transfer : Checking - One Zero' },
        { name: 'Transferwise' },
        { name: 'Shufersal' },
      ])
    ).toEqual(['Cafe', 'Transferwise', 'Shufersal']);
  });
});

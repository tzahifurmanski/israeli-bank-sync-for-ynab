import { providerTile, sessionCardStatus } from './session-card-view.js';
import { PROVIDER_KEYS } from './dashboard-view.js';
import { SYNC_PROVIDERS } from './sync-providers.js';

describe('providerTile', () => {
  it('maps every canonical provider id used by session-writer / accounts.json', () => {
    expect(providerTile('max')).toEqual({ mono: 'MX', cls: 'pv-max' });
    expect(providerTile('isracard')).toEqual({ mono: 'IC', cls: 'pv-isracard' });
    expect(providerTile('visaCal')).toEqual({ mono: 'CAL', cls: 'pv-cal' });
    expect(providerTile('oneZero')).toEqual({ mono: 'OZ', cls: 'pv-onezero' });
    expect(providerTile('hapoalim')).toEqual({ mono: 'BH', cls: 'pv-hapoalim' });
    expect(providerTile('amex')).toEqual({ mono: 'AX', cls: 'pv-amex' });
  });

  it('paints every provider the app syncs with its dashboard tile, never the fallback', () => {
    for (const provider of SYNC_PROVIDERS) {
      expect(providerTile(provider).cls).toBe(`pv-${PROVIDER_KEYS[provider]}`);
    }
  });

  it('maps legacy short-slug aliases', () => {
    expect(providerTile('isrcrd').cls).toBe('pv-isracard');
    expect(providerTile('vcal').cls).toBe('pv-cal');
    expect(providerTile('onezr')).toEqual({ mono: 'OZ', cls: 'pv-onezero' });
    expect(providerTile('hpoa').cls).toBe('pv-hapoalim');
  });

  it('resolves provider ids case-insensitively (oneZero regression guard)', () => {
    // The design-handoff map only had lowercase "onezero"; the real provider
    // value is camelCase "oneZero". Guard both so neither renders a wrong tile.
    expect(providerTile('onezero')).toEqual({ mono: 'OZ', cls: 'pv-onezero' });
    expect(providerTile('OneZero').cls).toBe('pv-onezero');
    expect(providerTile('MAX').cls).toBe('pv-max');
  });

  it('falls back to initials on pv-cal for unknown providers (never blank)', () => {
    expect(providerTile('paypal')).toEqual({ mono: 'PA', cls: 'pv-cal' });
    expect(providerTile('x')).toEqual({ mono: 'X', cls: 'pv-cal' });
    expect(providerTile('')).toEqual({ mono: '??', cls: 'pv-cal' });
  });
});

describe('sessionCardStatus', () => {
  const stats = (newCount: number, pendingMatches: number) => ({
    new: newCount,
    pendingMatches,
  });

  it('shows "Imported" for imported sessions regardless of stats', () => {
    expect(sessionCardStatus({ status: 'imported', stats: stats(5, 2) })).toEqual({
      kind: 'imported',
      label: 'Imported',
    });
  });

  it('shows "Ready to import" when nothing needs review', () => {
    expect(sessionCardStatus({ status: 'pending_review', stats: stats(0, 0) })).toEqual({
      kind: 'ready',
      label: 'Ready to import',
    });
  });

  it('shows "{n} to review" counting new + pendingMatches', () => {
    expect(sessionCardStatus({ status: 'pending_review', stats: stats(3, 2) })).toEqual({
      kind: 'review',
      label: '5 to review',
    });
  });

  it('labels a closed session "Closed" even though rows remain uncounted', () => {
    expect(sessionCardStatus({ status: 'closed', stats: stats(0, 2) })).toEqual({
      kind: 'closed',
      label: 'Closed',
    });
  });

  it('treats partially_imported like a normal (non-imported) session', () => {
    expect(sessionCardStatus({ status: 'partially_imported', stats: stats(1, 0) })).toEqual({
      kind: 'review',
      label: '1 to review',
    });
    expect(sessionCardStatus({ status: 'partially_imported', stats: stats(0, 0) }).kind).toBe(
      'ready'
    );
  });
});

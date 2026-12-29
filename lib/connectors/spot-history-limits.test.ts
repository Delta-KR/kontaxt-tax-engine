import { describe, expect, it } from 'vitest';
import { exchangeHistoryCapability, exchangeHistoryTimeRange } from './exchange-history';
import { spotHistoryEarliestStartDate, spotHistoryLimits, spotHistoryProviderTimeFilter, spotHistoryTimeRange, spotHistoryResultSchema, spotHistoryJson, spotHistoryCsv } from './spot-history';
import { syntheticBitoproSpotHistory } from '@/lib/testing/bitopro-spot-ledger-fixtures';

const NOW = Date.parse('2026-09-22T12:00:00+09:00');
const scope = { exchangeSlug: 'bitvavo', symbol: 'BTC/EUR', startDate: '2026-09-21', endDate: '2026-09-21' };
describe('provider-specific spot history intervals', () => {
  it('only offers completed BingX dates wholly inside its rolling seven-day retention', () => {
    const midnight = Date.parse('2026-09-29T00:00:00+09:00');
    const bingx = { exchangeSlug: 'bingx', symbol: 'BTC/USDT', startDate: '2026-09-22', endDate: '2026-09-28' };
    expect(spotHistoryLimits('bingx')).toEqual({ maxDays: 7, historyDays: 7 });
    expect(exchangeHistoryCapability('bingx')).toMatchObject({ maxDays: 7, historyDays: 7 });
    expect(spotHistoryEarliestStartDate('bingx', midnight)).toBe('2026-09-22');
    expect(spotHistoryTimeRange(bingx, midnight)).not.toBeNull();
    expect(spotHistoryTimeRange(bingx, midnight + 1)).toBeNull();
    expect(spotHistoryEarliestStartDate('bingx', midnight + 1)).toBe('2026-09-23');
    expect(spotHistoryTimeRange({ ...bingx, startDate: '2026-09-23' }, midnight + 1)).not.toBeNull();
    expect(spotHistoryTimeRange({ ...bingx, startDate: '2026-09-21' }, midnight)).toBeNull();
    expect(spotHistoryTimeRange({ ...bingx, endDate: '2026-09-29' }, midnight + 1)).toBeNull();
    expect(spotHistoryProviderTimeFilter('bingx')).toBe('from-to-requested-unverified');
  });

  it('uses one completed KST day for Bitvavo while generic CCXT providers keep 31 days', () => {
    expect(spotHistoryLimits('bitvavo')).toEqual({ maxDays: 1 });
    expect(exchangeHistoryCapability('bitvavo')).toMatchObject({ kind: 'ccxt', maxDays: 1 });
    expect(spotHistoryTimeRange(scope, NOW)).toEqual({ startTime: Date.parse('2026-09-20T15:00:00Z'), endTime: Date.parse('2026-09-21T14:59:59.999Z') });
    expect(spotHistoryTimeRange({ ...scope, startDate: '2026-09-20' }, NOW)).toBeNull();
    const request = { ...scope, startDate: '2026-09-20', ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', credentials: { apiKey: 'synthetic-key', secret: 'synthetic-secret' }, readOnlyConfirmation: true as const };
    expect(exchangeHistoryTimeRange(request, NOW)).toBeNull();
    expect(spotHistoryTimeRange({ ...scope, exchangeSlug: 'mexc', startDate: '2026-08-22' }, NOW)).not.toBeNull();
    expect(exchangeHistoryCapability('mexc')).toMatchObject({ maxDays: 31 });
  });
  it('allows historical single-day Bitvavo requests without inventing a recency limit', () => {
    expect(spotHistoryTimeRange({ ...scope, startDate: '2020-01-01', endDate: '2020-01-01' }, NOW)).not.toBeNull();
    expect(spotHistoryTimeRange({ ...scope, startDate: '2026-09-22', endDate: '2026-09-22' }, NOW)).toBeNull();
  });
  it('sends both Gate boundaries for at most 30 completed KST days, without a guessed retention cutoff', () => {
    expect(spotHistoryLimits('gate')).toEqual({ maxDays: 30 });
    expect(exchangeHistoryCapability('gate')).toMatchObject({ kind: 'ccxt', maxDays: 30 });
    expect(spotHistoryTimeRange({ ...scope, exchangeSlug: 'gate', startDate: '2026-08-23' }, NOW)).not.toBeNull();
    expect(spotHistoryTimeRange({ ...scope, exchangeSlug: 'gate', startDate: '2026-08-22' }, NOW)).toBeNull();
    expect(spotHistoryTimeRange({ ...scope, exchangeSlug: 'gate', startDate: '2020-01-01', endDate: '2020-01-30' }, NOW)).not.toBeNull();
    expect(spotHistoryTimeRange({ ...scope, exchangeSlug: 'gate', startDate: '2026-09-22', endDate: '2026-09-22' }, NOW)).toBeNull();
    expect(spotHistoryProviderTimeFilter('gate')).toBe('from-to-requested-unverified');
  });
  it('keeps every BitoPro requested midnight inside the rolling 90-day window', () => {
    const midnight = Date.parse('2026-09-22T00:00:00+09:00');
    const oldest = new Date(midnight - 90 * 86_400_000 + 9 * 3_600_000).toISOString().slice(0, 10);
    const earliest = { ...scope, exchangeSlug: 'bitopro', startDate: oldest, endDate: oldest };
    expect(spotHistoryLimits('bitopro')).toEqual({ maxDays: 31, historyDays: 90 });
    expect(exchangeHistoryCapability('bitopro')).toMatchObject({ kind: 'ccxt', maxDays: 31, historyDays: 90 });
    expect(spotHistoryTimeRange(earliest, midnight)).not.toBeNull();
    expect(spotHistoryTimeRange(earliest, midnight + 1)).toBeNull();
    const nextDay = new Date(midnight - 89 * 86_400_000 + 9 * 3_600_000).toISOString().slice(0, 10);
    expect(spotHistoryTimeRange({ ...earliest, startDate: nextDay, endDate: nextDay }, NOW)).not.toBeNull();
    expect(spotHistoryTimeRange({ ...scope, exchangeSlug: 'bitopro', startDate: '2026-08-22' }, NOW)).not.toBeNull();
    expect(spotHistoryTimeRange({ ...scope, exchangeSlug: 'bitopro', startDate: '2026-08-21' }, NOW)).toBeNull();
  });
});
describe('provider date filter metadata', () => {
  it.each(['coincheck'])('%s evidence rejects a server-time-filter claim', adapterId => {
    const source = syntheticBitoproSpotHistory('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const result = { ...source, exchangeSlug: adapterId, adapterId, providerTimeFilter: 'none-local-filter-only' as const, scope: { ...source.scope, exchangeSlug: adapterId } };
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(true);
    expect(spotHistoryResultSchema.safeParse({ ...result, providerTimeFilter: 'since-requested-unverified' }).success).toBe(false);
    expect(spotHistoryJson(result)).toContain('none-local-filter-only');
    expect(spotHistoryCsv(result)).toContain('none-local-filter-only');
  });
  it.each(['bitopro', 'whitebit', 'bitvavo'])('records %s native from/to requests in schema and both export formats', adapterId => {
    const source = syntheticBitoproSpotHistory('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const result = { ...source, exchangeSlug: adapterId, adapterId, scope: { ...source.scope, exchangeSlug: adapterId } };
    expect(spotHistoryProviderTimeFilter('bitopro')).toBe('from-to-requested-unverified');
    expect(spotHistoryProviderTimeFilter('bitso')).toBe('none-local-filter-only');
    expect(spotHistoryProviderTimeFilter('coincheck')).toBe('none-local-filter-only');
    expect(spotHistoryProviderTimeFilter('whitebit')).toBe('from-to-requested-unverified');
    expect(spotHistoryProviderTimeFilter('bitbank')).toBe('since-requested-unverified');
    expect(spotHistoryProviderTimeFilter('bitvavo')).toBe('from-to-requested-unverified');
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(true);
    expect(spotHistoryResultSchema.safeParse({ ...result, providerTimeFilter: 'since-requested-unverified' }).success).toBe(false);
    expect(spotHistoryResultSchema.safeParse({ ...result, providerTimeFilter: 'none-local-filter-only' }).success).toBe(false);
    expect(spotHistoryJson(result)).toContain('from-to-requested-unverified');
    expect(spotHistoryCsv(result)).toContain('from-to-requested-unverified');
  });
});

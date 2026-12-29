import { describe, expect, it } from 'vitest';
import { spotHistoryRequestSchema, spotHistoryResultSchema, spotHistoryCsv, spotHistoryJson } from './spot-history';
import { exchangeHistoryMatchesRequest, exchangeHistoryRequestSchema } from './exchange-history';
import { syntheticCoinbaseExchangeSpotHistory } from '@/lib/testing/coinbase-exchange-spot-ledger-fixtures';

const ownerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const after = '900719925474099312345678901234567890123456789012345678901234567891';
const request = () => ({ ownerId, exchangeSlug: 'coinbase-exchange', symbol: 'BTC/USD',
  startDate: '2026-09-27', endDate: '2026-09-27', credentials: { apiKey: 'key', secret: 'secret', password: 'pass' },
  readOnlyConfirmation: true as const, coinbaseAfter: after });
function page() {
  const result = syntheticCoinbaseExchangeSpotHistory(ownerId);
  result.coinbaseExchangeEvidence!.request.after = after;
  result.coinbaseExchangeEvidence!.pagination = { nextAfter: result.records[0].id!, state: 'more' };
  return result;
}

describe('Coinbase Exchange page contract', () => {
  it('round trips exact long cursors through the union, JSON and CSV', () => {
    expect(exchangeHistoryRequestSchema.parse(request())).toMatchObject({ coinbaseAfter: after });
    const result = spotHistoryResultSchema.parse(page());
    expect(JSON.parse(spotHistoryJson(result)).coinbaseExchangeEvidence.request.after).toBe(after);
    expect(spotHistoryCsv(result)).toContain(after);
    expect(exchangeHistoryMatchesRequest(result, request())).toBe(true);
  });
  it.each(['', '01', '-1', '+1', '1e3', '1.0', ' 1', '1\n', '1,2', 'a', '1'.repeat(257)])('rejects invalid requested cursor %j', value => {
    expect(() => spotHistoryRequestSchema.safeParse({ ...request(), coinbaseAfter: value })).not.toThrow();
    expect(spotHistoryRequestSchema.safeParse({ ...request(), coinbaseAfter: value }).success).toBe(false);
  });
  it('does not turn another provider cursor into a Coinbase request', () => {
    expect(exchangeHistoryRequestSchema.safeParse({ ...request(), exchangeSlug: 'bitstamp', credentials: { apiKey: 'key', secret: 'secret' } }).success).toBe(false);
  });
  it('matches first and older pages separately', () => {
    const result = page();
    expect(exchangeHistoryMatchesRequest(result, { ...request(), coinbaseAfter: '10' })).toBe(false);
    const { coinbaseAfter: _, ...first } = request();
    expect(exchangeHistoryMatchesRequest(result, first)).toBe(false);
    expect(exchangeHistoryMatchesRequest(syntheticCoinbaseExchangeSpotHistory(ownerId), first)).toBe(true);
  });
  it.each(['not-a-number', '-1', '1'.repeat(257)])('rejects malformed cursor evidence without throwing %j', value => {
    const result = page();
    result.coinbaseExchangeEvidence!.request.after = value;
    result.coinbaseExchangeEvidence!.pagination!.nextAfter = value;
    expect(() => spotHistoryResultSchema.safeParse(result)).not.toThrow();
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(false);
  });
  it.each([after, (BigInt(after) + 1n).toString()])('does not allow a repeated or forward cursor', value => {
    const result = page(); result.coinbaseExchangeEvidence!.pagination!.nextAfter = value;
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(false);
  });
  it('requires explicit continuation state on requested older pages', () => {
    const result = page(); delete result.coinbaseExchangeEvidence!.pagination;
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(false);
  });
  it('retains old exported first pages without new optional evidence', () => {
    expect(spotHistoryResultSchema.safeParse(syntheticCoinbaseExchangeSpotHistory(ownerId)).success).toBe(true);
  });
  it('distinguishes missing cursor, native empty page, and locally filtered empty subset', () => {
    const result = page();
    result.coinbaseExchangeEvidence!.pagination = { nextAfter: null, state: 'cursor-unavailable' };
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(true);
    result.coinbaseExchangeEvidence!.pagination.state = 'empty-page';
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(false);
    result.records = []; result.recordsReceived = 0;
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(true);
    result.recordsReceived = 1; result.recordsOutsideRange = 1;
    result.coinbaseExchangeEvidence!.pagination = { nextAfter: '1', state: 'more' };
    expect(spotHistoryResultSchema.safeParse(result).success).toBe(true);
  });
});

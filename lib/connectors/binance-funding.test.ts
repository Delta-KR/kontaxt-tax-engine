import { describe, expect, it } from 'vitest';
import { fundingCsv, fundingResultEnvelopeSchema, fundingScopeSchema, fundingTimeRange, parseFundingPage } from './binance-funding';
import { syntheticDeposit, syntheticWithdrawal, syntheticFundingResult } from '@/lib/testing/binance-funding-fixtures';

const scope = { coin: 'USDT', startDate: '2026-09-01', endDate: '2026-09-01' };
describe('normalized funding response boundary', () => {
  const valid = () => syntheticFundingResult('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', scope);
  it('accepts precise, empty and partial pages without modifying records', () => {
    const result = valid();
    expect(fundingResultEnvelopeSchema.parse(result)).toEqual(result);
    result.deposits.records = []; result.withdrawals.records = [];
    expect(fundingResultEnvelopeSchema.safeParse(result).success).toBe(true);
    expect(fundingResultEnvelopeSchema.safeParse(syntheticFundingResult(result.ownerId, scope, true)).success).toBe(true);
  });
  it('rejects malformed pages and timestamps before rendering or CSV export', () => {
    const result = valid();
    for (const patch of [{ deposits: null }, { withdrawals: {} }, { fetchedAt: 'invalid' }, { accountId: '' }, { requestedRange: { startTime: 2, endTime: 1 } }]) {
      expect(fundingResultEnvelopeSchema.safeParse({ ...result, ...patch }).success).toBe(false);
    }
    expect(fundingResultEnvelopeSchema.safeParse({ ...result, deposits: { ...result.deposits, records: 'not-an-array' } }).success).toBe(false);
  });
  it('rejects cross-account, cross-coin and inconsistent page metadata', () => {
    for (const mutate of [
      (r: ReturnType<typeof valid>) => { r.deposits.records[0].sourceId = 'another-account'; },
      (r: ReturnType<typeof valid>) => { r.deposits.records[0].coin = 'BTC'; },
      (r: ReturnType<typeof valid>) => { r.deposits.records.push(r.deposits.records[0]); },
      (r: ReturnType<typeof valid>) => { r.deposits.kind = 'withdrawal'; },
      (r: ReturnType<typeof valid>) => { r.deposits.status = 'limit-reached'; },
      (r: ReturnType<typeof valid>) => { r.status = 'partial'; },
      (r: ReturnType<typeof valid>) => { r.deposits.records[0].transactionFee = '0'; },
    ]) {
      const result = valid(); mutate(result);
      expect(fundingResultEnvelopeSchema.safeParse(result).success).toBe(false);
    }
  });
});
describe('funding records: synthetic official-specification fixtures only', () => {
  it('preserves decimals beyond Number precision, long IDs, unknown status, exact text and absent fee', () => {
    const d = parseFundingPage([{ ...syntheticDeposit, status: 987 }], 'deposit', 'owner-account', 'USDT')?.records[0];
    expect(d).toMatchObject({ id: '9007199254740993123', amount: '0.000000000000000001', status: '987', transactionFee: null, feeAsset: null });
    const w = parseFundingPage([syntheticWithdrawal], 'withdrawal', 'owner-account', 'USDT')?.records[0];
    expect(w).toMatchObject({ amount: '9007199254740993.123456789012345678', transactionFee: '0.000000000000000001', applyTime: '2026-09-01 01:02:03', completeTime: '', network: null, txId: 'Internal', amountBasis: 'unverified' });
  });
  it('preserves missing and empty hash/address rather than manufacturing an on-chain transfer', () => {
    const rows = [{ id: '1', coin: 'USDT' }, { id: '2', coin: 'USDT', txId: '', address: '' }];
    const p = parseFundingPage(rows, 'withdrawal', 'a', 'USDT');
    expect(p?.records[0]).toMatchObject({ amount: null, txId: null, address: null, status: null, transactionFee: null });
    expect(p?.records[1]).toMatchObject({ txId: '', address: '' });
  });
  it('keeps distinct records sharing a hash, even between deposit and withdrawal', () => {
    const p = parseFundingPage([syntheticDeposit, { ...syntheticDeposit, id: 'other' }], 'deposit', 'a', 'USDT');
    expect(p?.records).toHaveLength(2);
    expect(parseFundingPage([{ ...syntheticWithdrawal, id: syntheticDeposit.id }], 'withdrawal', 'a', 'USDT')?.records[0].sourceId).not.toBe(p?.records[0].sourceId);
  });
  it('rejects repeated native IDs and wrong-coin rows rather than dropping them', () => {
    expect(parseFundingPage([syntheticDeposit, syntheticDeposit], 'deposit', 'a', 'USDT')).toBeNull();
    expect(parseFundingPage([{ ...syntheticDeposit, coin: 'BTC' }], 'deposit', 'a', 'USDT')).toBeNull();
  });
  it.each(['-1', 'NaN', 'Infinity', '1e-18', '1,000', ' 1', '1'.repeat(257)])('rejects malformed or oversized quantity %s', (amount) => {
    expect(parseFundingPage([{ ...syntheticDeposit, amount }], 'deposit', 'a', 'USDT')).toBeNull();
  });
  it('retains literal zero fees and excludes unknown fields, private notes and txKey', () => {
    const p = parseFundingPage([{ ...syntheticWithdrawal, transactionFee: '0.00000000', info: 'private-note', txKey: 'private-tx-key', email: 'private@example.com' }], 'withdrawal', 'a', 'USDT');
    expect(p?.records[0].transactionFee).toBe('0.00000000');
    expect(JSON.stringify(p)).not.toMatch(/private|email|txKey|info/);
  });
  it('rejects unsafe numeric IDs/timestamps and control characters', () => {
    for (const patch of [{ id: 9007199254740992 }, { insertTime: 9007199254740992 }, { address: 'a\nb' }]) {
      expect(parseFundingPage([{ ...syntheticDeposit, ...patch }], 'deposit', 'a', 'USDT')).toBeNull();
    }
  });
  it('retains empty pages, marks 1000 rows partial and rejects more without truncation', () => {
    expect(parseFundingPage([], 'deposit', 'a', 'USDT')).toMatchObject({ status: 'page-returned', records: [] });
    const rows = Array.from({ length: 1000 }, (_, id) => ({ ...syntheticDeposit, id: String(id) }));
    expect(parseFundingPage(rows, 'deposit', 'a', 'USDT')).toMatchObject({ status: 'limit-reached' });
    expect(parseFundingPage([...rows, { ...syntheticDeposit, id: '1001' }], 'deposit', 'a', 'USDT')).toBeNull();
  });
  it('validates actual calendar dates and encodes KST boundaries exactly, clamping today', () => {
    expect(fundingScopeSchema.safeParse({ ...scope, startDate: '2026-02-30' }).success).toBe(false);
    expect(fundingTimeRange(scope, Date.parse('2026-09-09T00:00:00Z'))).toEqual({ startTime: Date.parse('2026-08-31T15:00:00Z'), endTime: Date.parse('2026-09-01T14:59:59.999Z') });
    const now = Date.parse('2026-09-01T03:04:05.678Z');
    expect(fundingTimeRange(scope, now)?.endTime).toBe(now);
    expect(fundingTimeRange({ ...scope, endDate: '2026-10-02' }, Date.parse('2026-11-01Z'))).toBeNull();
  });
  it('keeps query metadata in an empty CSV and distinguishes null from empty text', () => {
    const result = syntheticFundingResult('owner', scope);
    const csv = fundingCsv(result);
    expect(csv).toContain('"requested_start_epoch_ms","1788188400000"');
    expect(csv).toContain('"nullFields"');
    expect(csv).toContain('transactionFee|feeAsset');
    expect(csv).toContain('"9007199254740993.123456789012345678"');
    result.deposits.records = []; result.withdrawals.records = [];
    expect(fundingCsv(result)).toContain('"coverage","requested-first-pages"');
  });
  it('escapes CSV formula-like text and quotes without evaluating it', () => {
    const result = syntheticFundingResult('owner', scope);
    result.deposits.records[0].txId = '=HYPERLINK("example")';
    expect(fundingCsv(result)).toContain('"\'=HYPERLINK(""example"")"');
  });
});

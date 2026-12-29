import { describe, expect, it } from 'vitest';
import { syntheticKrakenLedger } from '@/lib/testing/kraken-ledger-history-fixtures';
import { compareKrakenLedgerTime, krakenLedgerFieldStates, krakenLedgerTimeRange, krakenLedgerCsv, krakenLedgerJson, krakenLedgerResultSchema } from './kraken-ledger-history';
const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const scope = { asset: 'BTC' as const, startDate: '2026-09-08', endDate: '2026-09-08' };
function parseLine(line: string) { return [...line.matchAll(/"((?:[^"]|"")*)"(?:,|$)/g)].map(m => m[1].replace(/""/g, '"')); }
describe('Kraken raw ledger selected-field evidence', () => {
  it.each(['-0', '+0', '0.0000', '-0.0001', '1e-8', ' 123 ', "'00012", '=1+2', '+SUM(1,2)', '1"2'])('CSV protects and restores exact text %j', input => {
    const result = syntheticKrakenLedger(owner, scope);
    result.records[0].raw.amount = input; Object.assign(result.records[0], krakenLedgerFieldStates(result.records[0].raw));
    const lines = krakenLedgerCsv(result).replace(/^\uFEFF/, '').split('\r\n');
    const headerIndex = lines.findIndex(line => line.startsWith('"sourceId"'));
    const headers = parseLine(lines[headerIndex]), row = parseLine(lines[headerIndex + 1]);
    const field = row[headers.indexOf('amount')];
    expect(field).toBe("'" + input); expect(field.slice(1)).toBe(input);
    expect(row[headers.indexOf('protectedFields')].split('|')).toContain('amount');
    const parsed = JSON.parse(krakenLedgerJson(result)); expect(parsed.records[0].raw.amount).toBe(input);
    expect(lines.some(line => line === '"startDate","\'2026-09-08","value"')).toBe(true);
  });
  it('separates null/empty/missing and preserves original number token type', () => {
    const result = syntheticKrakenLedger(owner, scope); delete result.records[0].raw.amount; result.records[0].raw.fee = ''; result.records[0].raw.balance = null;
    Object.assign(result.records[0], krakenLedgerFieldStates(result.records[0].raw));
    const record = JSON.parse(krakenLedgerJson(result)).records[0];
    expect(record.raw).not.toHaveProperty('amount'); expect(record.raw.fee).toBe(''); expect(record.raw.balance).toBeNull();
    expect(record.missingFields).toContain('amount'); expect(record.blankFields).toContain('fee'); expect(record.nullFields).toContain('balance');
    expect(record.jsonNumberFields).toEqual(['time']); expect(record.raw.time).toMatch(/\.123456789$/);
  });
  it('does not accept tampered count, source, state metadata or range', () => {
    for (const change of [(v: any) => { v.count = 3; }, (v: any) => { v.records[0].sourceId = 'foreign'; },
      (v: any) => { v.records[0].nullFields = []; }, (v: any) => { v.records[0].raw.asset = 'ZUSD'; },
      (v: any) => { v.records[1].ledgerId = v.records[0].ledgerId; }, (v: any) => { v.records[0].raw.time = '0'; }]) {
      const result = syntheticKrakenLedger(owner, scope); change(result); expect(krakenLedgerResultSchema.safeParse(result).success).toBe(false);
    }
  });
  it('compares fractional second boundaries without Number rounding', () => {
    expect(compareKrakenLedgerTime('1788783600.000000000000000001', '1788783600')).toBe(1);
    expect(compareKrakenLedgerTime('1788783599.999999999999999999', '1788783600')).toBe(-1);
    expect(compareKrakenLedgerTime('1788783600.0000', '1788783600')).toBe(0);
  });
  it('restricts completed KST ranges to 31 days lookback, 7 selected days and two-minute margin', () => {
    const now = Date.parse('2026-09-09T00:02:00+09:00');
    expect(krakenLedgerTimeRange(scope, now)).not.toBeNull(); expect(krakenLedgerTimeRange(scope, now - 1)).toBeNull();
    expect(krakenLedgerTimeRange({ ...scope, startDate: '2026-09-02' }, now)).not.toBeNull();
    for (const patch of [{ startDate: '2026-09-01' }, { endDate: '2026-09-09' }, { startDate: '2026-08-01' }, { startDate: '2026-02-30' }]) expect(krakenLedgerTimeRange({ ...scope, ...patch }, now)).toBeNull();
  });
});

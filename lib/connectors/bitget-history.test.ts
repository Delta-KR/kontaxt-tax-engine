import { describe, expect, it } from 'vitest';
import Papa from 'papaparse';
import { bitgetHistoryCsv, bitgetHistoryTimeRange, parseBitgetHistoryPage, type BitgetHistoryResult } from './bitget-history';

// Synthetic specification fixtures. Not downloaded files or actual-account proof.
// https://www.bitget.com/docs/catalog/trading/order-management
const row = { execId: '90071992547409931234', category: 'SPOT', orderId: '90071992547409930000',
  symbol: 'BTCUSDT', side: 'buy', orderType: 'market', execPrice: '9007199254740993.123456789012345678',
  execQty: '0.000000000000000001', execValue: '0', createdTime: '1788188400000', updatedTime: '1788188400001',
  feeDetail: [{ feeCoin: 'BGB', fee: '-0.000000000000000001' }, { feeCoin: 'USDT', fee: '+0.00' }] };
const parse = (list: unknown[], cursor: unknown = '900') => parseBitgetHistoryPage({ list, cursor }, 'account');
const scope = { startDate: '2026-09-01', endDate: '2026-09-01' };
const now = Date.parse('2026-09-09T00:00:00Z');

describe('Bitget raw values, no calculation semantics', () => {
  it('retains large decimal/ID strings, signed multi-asset fees and literal zero', () => {
    expect(parse([row])?.records[0]).toMatchObject({ ...row,
      feeDetail: row.feeDetail.map((fee) => ({ ...fee, missingFields: [], nullFields: [] })),
      sourceId: 'bitget:account:UTA:SPOT:90071992547409931234', missingFields: [], nullFields: [],
    });
  });
  it('distinguishes missing, explicit null, blank and empty fee arrays, including nested fields', () => {
    const a = parse([{ execId: '1', category: 'SPOT', execQty: '', execValue: null, feeDetail: [{ fee: '', feeCoin: null }, {}] }])?.records[0];
    expect(a?.execQty).toBe(''); expect(a?.execValue).toBeNull();
    expect(a?.missingFields).toContain('execPrice'); expect(a?.missingFields).not.toContain('execValue');
    expect(a?.nullFields).toEqual(['execValue']);
    expect(a?.feeDetail).toEqual([{ feeCoin: null, fee: '', missingFields: [], nullFields: ['feeCoin'] },
      { feeCoin: null, fee: null, missingFields: ['feeCoin', 'fee'], nullFields: [] }]);
    expect(parse([{ execId: '1', category: 'SPOT', feeDetail: [] }])?.records[0].feeDetail).toEqual([]);
    const absent = parse([{ execId: '1', category: 'SPOT' }])?.records[0];
    const explicit = parse([{ execId: '1', category: 'SPOT', feeDetail: null }])?.records[0];
    expect(absent?.missingFields).toContain('feeDetail'); expect(explicit?.nullFields).toContain('feeDetail');
  });
  it('drops unselected response fields, free-text notes and credentials', () => {
    const parsed = parse([{ ...row, apiKey: 'private', clientOid: 'private', email: 'private', note: 'private',
      feeDetail: [{ fee: '0', feeCoin: 'USDT', privateNote: 'private' }] }]);
    expect(JSON.stringify(parsed)).not.toContain('private');
  });
  it.each(['NaN', 'Infinity', '1e-8', ' 1', '1,000', '1.'.repeat(2), '1'.repeat(257)])('rejects malformed decimal %s', (execQty) => {
    expect(parse([{ ...row, execQty }])).toBeNull();
  });
  it.each([{ execId: 9007199254740992 }, { createdTime: 1788188400000 }, { category: 'MARGIN' },
    { side: 'buy\nprivate' }, { feeDetail: '{}' }, { feeDetail: Array(21).fill({ fee: '0' }) }])('rejects unsafe source shape %j', (patch) => {
    expect(parse([{ ...row, ...patch }])).toBeNull();
  });
  it('allows at most 100 rows per page without truncating', () => {
    expect(parse(Array(100).fill(row))?.records).toHaveLength(100);
    expect(parse(Array(101).fill(row))).toBeNull();
  });
  it.each([undefined, null, '', 100, 'https://example.com', '9'.repeat(65)])('does not forward undocumented cursor %s', (cursor) => {
    expect(parseBitgetHistoryPage({ list: [row], cursor }, 'account')?.cursor).toBeNull();
  });
});

describe('completed KST dates within the 89-date product window', () => {
  it('encodes a completed day with exact inclusive epoch request bounds', () => {
    expect(bitgetHistoryTimeRange(scope, now)).toEqual({ startTime: 1788188400000, endTime: 1788274799999 });
  });
  it('accepts 30 days and refuses 31 days and the 90th prior date', () => {
    expect(bitgetHistoryTimeRange({ startDate: '2026-08-10', endDate: '2026-09-08' }, now)).not.toBeNull();
    expect(bitgetHistoryTimeRange({ startDate: '2026-08-09', endDate: '2026-09-08' }, now)).toBeNull();
    const today = Date.parse('2026-09-09T00:00:00+09:00');
    for (const days of [89, 90]) {
      const date = new Date(today - days * 86400000 + 9 * 3600000).toISOString().slice(0, 10);
      expect(bitgetHistoryTimeRange({ startDate: date, endDate: date }, now) !== null).toBe(days === 89);
    }
  });
  it.each([{ startDate: '2026-02-30', endDate: '2026-03-01' }, { startDate: '2026-09-09', endDate: '2026-09-09' },
    { startDate: '2026-09-02', endDate: '2026-09-01' }])('rejects invalid/future/reversed dates %j', (input) => {
    expect(bitgetHistoryTimeRange(input, now)).toBeNull();
  });
  it('waits two minutes after the selected date ends', () => {
    expect(bitgetHistoryTimeRange(scope, Date.parse('2026-09-01T15:01:59.999Z'))).toBeNull();
    expect(bitgetHistoryTimeRange(scope, Date.parse('2026-09-01T15:02:00Z'))).not.toBeNull();
  });
});

describe('recoverable raw CSV values', () => {
  it('round-trips exact text, null metadata, fee arrays and protective prefixes', () => {
    const records = parse([{ ...row, symbol: '=HYPERLINK("x")', side: "'123", orderType: '', execValue: null }])!.records;
    const result: BitgetHistoryResult = { ownerId: 'not-exported', accountId: 'account', scope,
      requestedRange: { startTime: 1788188400000, endTime: 1788274799999 }, requestedAt: '2026-09-09T00:00:00Z',
      fetchedAt: '2026-09-09T00:00:01Z', source: 'Bitget UTA SPOT', status: 'pages-returned', coverageBasis: 'unverified',
      stopReason: 'empty-page', pagesRead: 2, records, connectorValidation: 'synthetic-only' };
    const csv = bitgetHistoryCsv(result);
    const dataPart = csv.split('\r\n\r\n')[1];
    const exported = Papa.parse<Record<string, string>>(dataPart, { header: true }).data[0];
    for (const key of exported.protectedFields.split('|')) exported[key] = exported[key].slice(1);
    expect(exported.execId).toBe(row.execId); expect(exported.execPrice).toBe(row.execPrice);
    expect(exported.symbol).toBe('=HYPERLINK("x")'); expect(exported.side).toBe("'123");
    expect(exported.nullFields).toContain('execValue'); expect(exported.execValue).toBe('');
    expect(JSON.parse(exported.feeDetail)).toEqual(records[0].feeDetail);
    expect(csv).not.toContain('not-exported'); expect(csv).toContain('"coverage","unverified"');
    expect(bitgetHistoryCsv({ ...result, records: [] })).toContain('"source","Bitget UTA SPOT"');
  });
});

import type { BitgetHistoryResult, BitgetHistoryRecord } from '@/lib/connectors/bitget-history';

/** UI-only invented records. Never contacts Bitget or a user database. */
export function syntheticBitgetHistory(ownerId: string, scope: { startDate: string; endDate: string }, partial = false): BitgetHistoryResult {
  const record: BitgetHistoryRecord = {
    sourceId: 'synthetic-bitget-record-001', execId: '90071992547409931234', orderId: '90071992547409930001', category: 'SPOT',
    symbol: 'BTCUSDT', side: 'buy', orderType: 'market', execPrice: '10000.125', execQty: '9007199254740993.123456789012345678',
    execValue: null, createdTime: null, updatedTime: '', missingFields: ['execValue'], nullFields: ['createdTime'],
    feeDetail: [
      { feeCoin: 'BGB', fee: '-0.000000000000000001', missingFields: [], nullFields: [] },
      { feeCoin: 'USDT', fee: '0', missingFields: [], nullFields: [] },
      { feeCoin: null, fee: '', missingFields: ['feeCoin'], nullFields: [] },
    ],
  };
  return {
    ownerId, accountId: '7'.repeat(64), scope,
    requestedRange: { startTime: Date.parse(`${scope.startDate}T00:00:00+09:00`), endTime: Date.parse(`${scope.endDate}T23:59:59.999+09:00`) },
    requestedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), source: 'Bitget UTA SPOT',
    connectorValidation: 'synthetic-only', coverageBasis: 'unverified', status: partial ? 'partial' : 'pages-returned',
    stopReason: partial ? 'limit-reached' : 'empty-page', pagesRead: partial ? 10 : 2,
    records: partial ? Array.from({ length: 1000 }, (_, i) => ({ ...record, execId: String(900_000 + i), sourceId: `synthetic-bitget-record-${i}` })) : [record],
  };
}

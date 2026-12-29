import { parseBitgetHistoryPage, type BitgetHistoryResult } from '@/lib/connectors/bitget-history';

/** Synthetic current UTA REST fill and public instrument; no real account data.
 * Uses the provider's reported base quantity, quote value and positive fee. */
export function syntheticBitgetLedgerHistory(
  ownerId: string,
  scope: { startDate?: string; endDate?: string } = {},
): BitgetHistoryResult {
  const startDate = scope.startDate ?? '2026-09-27', endDate = scope.endDate ?? startDate;
  const startTime = Date.parse(`${startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const timestamp = String(Date.parse(`${startDate}T12:00:00+09:00`));
  const requestedAt = new Date(endTime + 120_001).toISOString();
  const accountId = 'b'.repeat(64);
  const native = {
    execId: '131111111111111111', execLinkId: '131111111111111112', orderId: '121111111111111111', clientOid: 'synthetic-uta-1',
    category: 'SPOT', symbol: 'BTCUSDT', orderType: 'market', side: 'buy',
    execPrice: '30000.00', execQty: '0.10000000', execValue: '3000.00000000',
    tradeScope: 'taker', tradeSide: 'open',
    feeDetail: [{ feeCoin: 'USDT', fee: '3.00000000' }],
    createdTime: timestamp, updatedTime: timestamp, execPnl: '0', isRPI: 'no',
  };
  const row = parseBitgetHistoryPage({ list: [native], cursor: null }, accountId)!.records[0];
  const market = {
    symbol: 'BTCUSDT', category: 'SPOT', baseCoin: 'BTC', quoteCoin: 'USDT', isRwa: 'NO', isReality: 'no',
    buyLimitPriceRatio: '0.02', sellLimitPriceRatio: '0.02', minOrderQty: '0.000001', maxOrderQty: '0',
    pricePrecision: '2', quantityPrecision: '6', quotePrecision: '8', minOrderAmount: '1',
    maxSymbolOrderNum: '', maxProductOrderNum: '400', status: 'online', maintainTime: '',
    maxPositionNum: '200', symbolType: 'crypto', launchTime: '1532454360000',
  };
  return {
    ownerId, accountId, scope: { startDate, endDate }, requestedRange: { startTime, endTime },
    requestedAt, fetchedAt: requestedAt, source: 'Bitget UTA SPOT',
    sourceVersion: 'bitget-uta-native-v1', numberEncoding: 'source-number-text-with-json-pointers',
    marketEvidenceStatus: 'available', marketEvidence: [{ symbol: market.symbol, category: 'SPOT', baseCoin: market.baseCoin,
      quoteCoin: market.quoteCoin, symbolType: market.symbolType, isReality: market.isReality, isRwa: market.isRwa,
      rawJson: JSON.stringify(market), jsonNumberPaths: [] }],
    status: 'partial', coverageBasis: 'unverified', stopReason: 'cursor-unverified', pagesRead: 1,
    records: [{ ...row, rawJson: JSON.stringify(native), jsonNumberPaths: [] }], connectorValidation: 'synthetic-only',
  };
}

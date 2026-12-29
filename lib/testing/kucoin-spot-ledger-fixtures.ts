import { kucoinHistorySourceId, type KucoinHistoryResult } from '@/lib/connectors/kucoin-history';

/** Synthetic Classic SPOT execution with explicitly zero fee and tax. No real
 * account data, fee asset assumption, or complete-history assertion. */
export function syntheticKucoinLedgerHistory(
  ownerId: string,
  scope: { symbol?: string; startDate?: string; endDate?: string } = {},
): KucoinHistoryResult {
  const symbol = scope.symbol ?? 'BTC-USDT';
  const startDate = scope.startDate ?? '2026-09-27', endDate = scope.endDate ?? startDate;
  const startTime = Date.parse(`${startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  const requestedAt = new Date(endTime + 120_001).toISOString(), accountId = 'c'.repeat(64);
  // A fixture's symbol is supplied with its explicit test assets. Production
  // identification always uses the separately captured public market response.
  const [baseCurrency, quoteCurrency] = symbol.split('-');
  const raw = { id: '1850011111111111111', tradeId: '1811111111111111111', orderId: 'synthetic-order-1',
    counterOrderId: 'synthetic-counter-order-1', symbol, side: 'buy' as const, liquidity: 'maker' as const,
    type: 'limit' as const, forceTaker: false, price: '30000.00', size: '0.10000000', funds: '3000.00000000',
    fee: '0.00000000', feeRate: '0', feeCurrency: quoteCurrency, stop: '', tradeType: 'TRADE' as const,
    tax: '0', taxRate: '0', createdAt: String(Date.parse(`${startDate}T12:00:00+09:00`)),
  };
  const market = { symbol, name: symbol, baseCurrency, quoteCurrency, feeCurrency: quoteCurrency, market: 'USDS',
    baseMinSize: '0.00001', quoteMinSize: '0.1', baseMaxSize: '10000000000', quoteMaxSize: '99999999',
    baseIncrement: '0.00000001', quoteIncrement: '0.000001', priceIncrement: '0.1', priceLimitRate: '0.01',
    minFunds: '0.1', isMarginEnabled: true, enableTrading: true, feeCategory: '1', makerFeeCoefficient: '1.00',
    takerFeeCoefficient: '1.00', st: false, callauctionIsEnabled: false,
    callauctionPriceFloor: null, callauctionPriceCeiling: null, callauctionFirstStageStartTime: null,
    callauctionSecondStageStartTime: null, callauctionThirdStageStartTime: null, tradingStartTime: null,
  };
  return { schemaVersion: 2, sourceVersion: 'kucoin-classic-native-v1', ownerId, accountId,
    scope: { symbol, startDate, endDate }, requestedRange: { startTime, endTime }, requestedAt, fetchedAt: requestedAt,
    source: 'KuCoin Classic SPOT', endpoint: '/api/v1/hf/fills', accountMode: 'CLASSIC', accountRole: 'main',
    status: 'empty-page-observed', coverageBasis: 'unverified', pagesRead: 2,
    marketEvidenceStatus: 'available', marketEvidence: { symbol, baseCurrency, quoteCurrency,
      rawJson: JSON.stringify(market), jsonNumberPaths: ['/feeCategory'] },
    records: [{ sourceId: kucoinHistorySourceId(accountId, symbol, raw.tradeId), raw,
      jsonNumberFields: ['id', 'tradeId', 'createdAt'], rawJson: JSON.stringify(raw),
      jsonNumberPaths: ['/id', '/tradeId', '/createdAt'] }],
    numberEncoding: 'exact-text-with-json-number-fields', connectorValidation: 'synthetic-only',
  };
}

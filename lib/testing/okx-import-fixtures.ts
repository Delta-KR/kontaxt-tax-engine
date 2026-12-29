import type { ImportPayload } from '@kontaxt/shared';
import { binanceTestPayload } from '@/lib/connectors/__tests__/binance-fixtures';

/** Synthetic input only; no user key, exchange response or tax result. */
export function okxTestImportPayload(date = '2026-09-04T14:59:59.999Z'): ImportPayload {
  const payload = binanceTestPayload([{ id: 'synthetic-okx-trade', date, type: 'BUY', coin: 'BTC', amount: 0.1, pricePerUnit: 60000, total: 6000, fee: 0.01, feeCurrency: 'USDT', quoteCurrency: 'USDT', exchange: 'OKX', source: { kind: 'api', accountId: 'synthetic-account', tradeId: '123456789', orderId: '987654321', market: 'BTC/USDT' } }]);
  return { ...payload, result: null };
}

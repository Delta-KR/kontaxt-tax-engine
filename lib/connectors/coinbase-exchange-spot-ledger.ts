import type { SpotHistoryResult } from './spot-history';
import { spotLedgerSource, type SpotLedgerFill, type SpotLedgerSource } from './spot-ledger-records';
import { fail } from './spot-ledger-values';

export const COINBASE_EXCHANGE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const COINBASE_EXCHANGE_USER_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const COINBASE_EXCHANGE_TRADE_ID = /^(?:0|[1-9]\d{0,255})$/;
const decimal = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const fields = new Set(['trade_id', 'product_id', 'order_id', 'user_id', 'profile_id', 'side', 'size', 'price', 'fee', 'funding_currency', 'liquidity', 'settled', 'created_at', 'usd_volume', 'market_type']);
const productFields = new Set(['id', 'base_currency', 'quote_currency', 'base_increment', 'quote_increment', 'display_name', 'min_market_funds', 'max_market_funds', 'base_min_size', 'base_max_size', 'margin_enabled', 'post_only', 'limit_only', 'cancel_only', 'status', 'status_message', 'trading_disabled', 'fx_stablecoin', 'max_slippage_percentage', 'auction_mode', 'high_bid_limit_percentage', 'type']);
function text(raw: SpotLedgerSource, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || !value || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return fail();
  return value;
}
/** RFC3339 source precision is retained in rawJson; the ledger has millisecond
 * dates. Floor only the sub-millisecond digits, without rounding into tomorrow. */
export function coinbaseExchangeTimestamp(value: unknown): number {
  if (typeof value !== 'string') return fail();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return fail();
  const [, y, m, d, h, min, s, , zone] = match;
  const date = new Date(Date.UTC(+y, +m - 1, +d));
  if (+y < 2009 || date.getUTCFullYear() !== +y || date.getUTCMonth() !== +m - 1 || date.getUTCDate() !== +d ||
      +h > 23 || +min > 59 || +s > 59 || (zone !== 'Z' && (+zone.slice(1, 3) > 23 || +zone.slice(4) > 59))) return fail();
  const timestamp = Date.parse(value);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) return fail();
  return timestamp;
}
export type CoinbaseExchangeMarket = { id: string; base: string; quote: string };
/** Public native product identity and the observed signed query travel inside
 * the owner-bound receipt. A CCXT symbol split is never market evidence. */
export function coinbaseExchangeMarketProof(result: SpotHistoryResult): CoinbaseExchangeMarket {
  const evidence = result.coinbaseExchangeEvidence;
  if (result.exchangeSlug !== 'coinbase-exchange' || result.adapterId !== 'coinbaseexchange' || !evidence) return fail();
  const raw = spotLedgerSource({ ...evidence.product, rawStatus: 'source-row' });
  const [base, quote] = result.scope.symbol.split('/');
  const id = text(raw, 'id');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || raw.base_currency !== base || raw.quote_currency !== quote ||
      (raw.margin_enabled !== undefined && typeof raw.margin_enabled !== 'boolean') || (raw.type !== undefined && raw.type !== 'spot') ||
      Object.keys(raw).some(key => !productFields.has(key))) return fail();
  for (const key of ['post_only', 'limit_only', 'cancel_only', 'trading_disabled', 'fx_stablecoin', 'auction_mode']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') return fail();
  }
  const request = evidence.request;
  if (request.productId !== id || request.marketType !== 'spot' || request.method !== 'GET' || request.path !== '/fills' || request.limit !== 100 ||
      request.startDate !== new Date(result.requestedRange.startTime).toISOString() ||
      request.endDate !== new Date(result.requestedRange.endTime + 1).toISOString()) return fail();
  return { id, base, quote };
}
/** Coinbase Exchange /fills only. Advanced Trade, RFQ, margin and unified
 * USD/USDC settlement need separate economic contracts. Exchange Trading Rules
 * §1.91 denominates fees in the native quote asset; /fills supplies the amount.
 * https://www.coinbase.com/legal/trading_rules
 * https://docs.cdp.coinbase.com/api-reference/exchange-api/rest-api/orders/get-all-fills */
export function parseCoinbaseExchangeSpotFill(raw: SpotLedgerSource, market: CoinbaseExchangeMarket): SpotLedgerFill {
  if (Object.keys(raw).some(key => !fields.has(key)) || raw.product_id !== market.id || raw.funding_currency !== market.quote ||
      raw.settled !== true || (raw.market_type !== undefined && raw.market_type !== 'spot') ||
      !['M', 'T', 'O'].includes(text(raw, 'liquidity')) || (raw.side !== 'buy' && raw.side !== 'sell')) return fail();
  const tradeId = text(raw, 'trade_id'), orderId = text(raw, 'order_id');
  if (!COINBASE_EXCHANGE_TRADE_ID.test(tradeId) || !COINBASE_EXCHANGE_UUID.test(orderId) ||
      !COINBASE_EXCHANGE_USER_ID.test(text(raw, 'user_id')) || !COINBASE_EXCHANGE_UUID.test(text(raw, 'profile_id'))) return fail();
  for (const key of ['price', 'size', 'fee']) {
    if (!decimal.test(text(raw, key))) return fail();
  }
  // usd_volume is reporting metadata, not native quote consideration. Unknown
  // economics fail closed; known negative fees/rebates stay available as raw.
  if (text(raw, 'fee').startsWith('-') || (raw.usd_volume !== undefined && !decimal.test(text(raw, 'usd_volume')))) return fail();
  return { tradeId, orderId, time: coinbaseExchangeTimestamp(raw.created_at), side: raw.side,
    price: text(raw, 'price'), amount: text(raw, 'size'), cost: null,
    fee: text(raw, 'fee'), feeCurrency: market.quote };
}

import type { SpotHistoryResult } from './spot-history';
import { spotLedgerSource, type SpotLedgerFill, type SpotLedgerSource } from './spot-ledger-records';
import { fail, fillProduct, ledgerDecimal } from './spot-ledger-values';

/** Native int64 IDs retain all source digits; never pass through Number. */
export const CRYPTO_COM_TRADE_ID = /^(?:0|[1-9]\d{0,255})$/;
const currency = /^[A-Z0-9]{1,16}$/;
const decimal = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,4})?$/;
const positiveDecimal = /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,4})?$/;
const fields = new Set(['account_id', 'event_date', 'journal_type', 'traded_quantity', 'traded_price', 'fees', 'fee_credits',
  'order_id', 'trade_id', 'trade_match_id', 'client_oid', 'taker_side', 'side', 'instrument_name', 'fee_instrument_name',
  'create_time', 'create_time_ns', 'match_count', 'match_index', 'isolation_id', 'isolation_type', 'transact_time_ns']);
const marketIntegers = new Set(['quote_decimals', 'quantity_decimals', 'expiry_timestamp_ms', 'last_updated_time']);
const marketDecimals = new Set(['price_tick_size', 'qty_tick_size', 'max_leverage', 'contract_size']);
const marketBooleans = new Set(['tradable', 'beta_product', 'margin_buy_enabled', 'margin_sell_enabled']);
const marketStrings = new Set(['symbol', 'inst_type', 'display_name', 'base_ccy', 'quote_ccy', 'underlying_symbol', 'product_type']);
const marketFields = new Set([...marketIntegers, ...marketDecimals, ...marketBooleans, ...marketStrings, 'event_details']);

function text(raw: SpotLedgerSource, key: string): string {
  const value = raw[key];
  if (!Object.hasOwn(raw, key) || typeof value !== 'string' || !value.trim() || value.length > 256 || /\p{C}/u.test(value)) return fail();
  return value;
}
function numberText(raw: SpotLedgerSource, key: string): string {
  const value = text(raw, key);
  if (!decimal.test(value)) return fail();
  return value;
}
function integer(raw: SpotLedgerSource, key: string): string {
  const value = text(raw, key);
  if (!CRYPTO_COM_TRADE_ID.test(value)) return fail();
  return value;
}
function milliseconds(raw: SpotLedgerSource, key: string, divisor: bigint): number {
  const value = BigInt(integer(raw, key)) / divisor;
  if (value < BigInt(Date.UTC(2009, 0, 1)) || value > 8_640_000_000_000_000n) return fail();
  return Number(value);
}

/** Execution ns has priority. The creation clock can legitimately be later.
 * Flooring nanoseconds prevents rounding an execution into the following day.
 * https://exchange-developer.crypto.com/exchange/v1/docs/api/rest/private-get-trades */
export function cryptoComRecordTimestamp(raw: SpotLedgerSource): number {
  const creation = Object.hasOwn(raw, 'create_time') ? milliseconds(raw, 'create_time', 1n) : undefined;
  const creationNs = Object.hasOwn(raw, 'create_time_ns') ? milliseconds(raw, 'create_time_ns', 1_000_000n) : undefined;
  if (creation !== undefined && creationNs !== undefined && creation !== creationNs) return fail();
  if (Object.hasOwn(raw, 'transact_time_ns')) return milliseconds(raw, 'transact_time_ns', 1_000_000n);
  return creation ?? creationNs ?? fail();
}

export type CryptoComSpotMarket = { id: string; base: string; quote: string; accountId: string | null };

/** CCY_PAIR identifies a spot instrument. Margin eligibility is not evidence
 * that an otherwise factual spot fill should be excluded. USD is the Exchange
 * USD Bundle denomination; it must not be rewritten to USDC or fiat holdings.
 * https://exchange-developer.crypto.com/exchange/v1/docs/api/rest/public-get-instruments
 * https://help.crypto.com/en/articles/6660134-usd-bundle */
export function cryptoComMarketProof(result: SpotHistoryResult): CryptoComSpotMarket {
  const evidence = result.cryptoComEvidence;
  if (result.exchangeSlug !== 'crypto-com-exchange' || result.scope.exchangeSlug !== 'crypto-com-exchange' || result.adapterId !== 'cryptocom' || !evidence) return fail();
  if (new TextEncoder().encode(evidence.market.rawJson).byteLength > 65_536 || evidence.market.jsonNumberPaths.length > 2048) return fail();
  let raw: SpotLedgerSource;
  try { raw = spotLedgerSource({ ...evidence.market, rawStatus: 'source-row' }); } catch { return fail(); }
  for (const [key, value] of Object.entries(raw)) {
    if (!marketFields.has(key)) return fail();
    if (marketIntegers.has(key) && (typeof value !== 'string' || !CRYPTO_COM_TRADE_ID.test(value))) return fail();
    if (marketDecimals.has(key) && (typeof value !== 'string' || value.length > 256 || !positiveDecimal.test(value))) return fail();
    if (marketBooleans.has(key) && typeof value !== 'boolean') return fail();
    if (marketStrings.has(key) && (typeof value !== 'string' || value.length > 256 || /\p{C}/u.test(value))) return fail();
    // Prediction-event payloads are not spot asset identity evidence.
    if (key === 'event_details' && value !== null) return fail();
  }
  for (const pointer of evidence.market.jsonNumberPaths) {
    if (!marketIntegers.has(pointer.slice(1)) && !marketDecimals.has(pointer.slice(1))) return fail();
  }
  const id = text(raw, 'symbol'), base = text(raw, 'base_ccy'), quote = text(raw, 'quote_ccy');
  if (!/^[A-Z0-9][A-Z0-9_]{0,127}$/.test(id) || !currency.test(base) || !currency.test(quote) || base === quote ||
      base === 'USD' || raw.inst_type !== 'CCY_PAIR' || raw.product_type !== 'DIGITAL_CURRENCIES' ||
      result.scope.symbol !== `${base}/${quote}` ||
      (raw.expiry_timestamp_ms !== undefined && raw.expiry_timestamp_ms !== '0') ||
      (raw.contract_size !== undefined && ledgerDecimal(text(raw, 'contract_size'), true) !== 1)) return fail();
  const request = evidence.request;
  if (request.method !== 'POST' || request.path !== '/exchange/v1/private/get-trades' || request.instrumentName !== id || request.limit !== 100 ||
      request.startTime !== result.requestedRange.startTime || request.endTime !== result.requestedRange.endTime + 1) return fail();
  const accountId = evidence.accountId;
  if (accountId !== null && (typeof accountId !== 'string' || !accountId.trim() || accountId.length > 256 || /\p{C}/u.test(accountId))) return fail();
  return { id, base, quote, accountId };
}

/** Fee credits are a separate non-transferable balance, not another asset fee.
 * A positive amount is a credit/reversal, not an expense to take an absolute
 * value of. Keep the original exact credit string in source metadata.
 * https://help.crypto.com/en/articles/12156464-fee-credits */
function nonpositive(value: string): string {
  if (!decimal.test(value) || value.length > 256) return fail();
  const unsigned = value.startsWith('-') ? value.slice(1) : value;
  if (!value.startsWith('-') && !/^0(?:\.0+)?(?:[eE][+-]?\d{1,4})?$/.test(value)) return fail();
  return unsigned;
}

export function parseCryptoComSpotFill(raw: SpotLedgerSource, market: CryptoComSpotMarket): SpotLedgerFill {
  if (Object.keys(raw).some(key => !fields.has(key)) || raw.instrument_name !== market.id ||
      raw.journal_type !== 'TRADING' || (raw.side !== 'BUY' && raw.side !== 'SELL') ||
      market.accountId === null || text(raw, 'account_id') !== market.accountId) return fail();
  const tradeId = integer(raw, 'trade_id'), orderId = integer(raw, 'order_id');
  if (Object.hasOwn(raw, 'trade_match_id')) integer(raw, 'trade_match_id');
  for (const key of ['match_count', 'match_index']) if (Object.hasOwn(raw, key)) integer(raw, key);
  if (Object.hasOwn(raw, 'taker_side') && raw.taker_side !== 'MAKER' && raw.taker_side !== 'TAKER') return fail();
  for (const key of ['client_oid', 'event_date', 'isolation_id', 'isolation_type']) {
    const value = raw[key];
    if (Object.hasOwn(raw, key) && value !== null && (typeof value !== 'string' || value.length > 256 || /\p{C}/u.test(value))) return fail();
  }
  const price = numberText(raw, 'traded_price'), amount = numberText(raw, 'traded_quantity');
  ledgerDecimal(price, true); ledgerDecimal(amount, true); fillProduct(price, amount);
  const fee = nonpositive(numberText(raw, 'fees')), feeCurrency = text(raw, 'fee_instrument_name');
  if (!currency.test(feeCurrency)) return fail();
  ledgerDecimal(fee, false);
  const feeCredits = Object.hasOwn(raw, 'fee_credits') ? numberText(raw, 'fee_credits') : undefined;
  if (feeCredits !== undefined) nonpositive(feeCredits);
  return { tradeId, orderId, time: cryptoComRecordTimestamp(raw), side: raw.side === 'BUY' ? 'buy' : 'sell',
    price, amount, cost: null, fee, feeCurrency,
    cryptoCom: { timestampKind: Object.hasOwn(raw, 'transact_time_ns') ? 'execution' : 'record-creation',
      ...(feeCredits !== undefined && { feeCredits }),
      ...(market.quote === 'USD' && { quoteCurrencyKind: 'usd-bundle' as const }),
      ...(feeCurrency === 'USD' && { feeCurrencyKind: 'usd-bundle' as const }) } };
}

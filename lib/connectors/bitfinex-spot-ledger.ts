import type { SpotHistoryResult } from './spot-history';
import type { SpotLedgerFill } from './spot-ledger-records';
import { fail, fillProduct, ledgerDecimal } from './spot-ledger-values';

export const BITFINEX_TRADE_ID = /^(?:0|[1-9]\d{0,255})$/;
export const BITFINEX_CONFIG_KEYS = 'pub:list:pair:exchange,pub:list:pair:futures,pub:list:pair:securities,pub:map:currency:sym,pub:map:currency:unit';
const decimal = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,4})?$/;
const currency = /^[A-Z0-9]{1,16}$/;
const nativeCurrency = /^[A-Z0-9]{1,64}$/;
const orderTypes = new Set(['LIMIT', 'MARKET', 'STOP', 'STOP LIMIT', 'TRAILING STOP', 'FOK', 'IOC']);
const numericPositions = new Set([0, 2, 3, 4, 5, 7, 8, 9, 11]);
export type BitfinexTuple = readonly (string | boolean | null)[];
type ArrayEvidence = { rawJson: string | null; jsonNumberPaths: string[]; rawStatus?: string };

function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 256 || /\p{C}/u.test(value)) return fail();
  return value;
}
function integer(value: unknown): string {
  const result = text(value);
  if (!BITFINEX_TRADE_ID.test(result)) return fail();
  return result;
}
function numberText(value: unknown): string {
  const result = text(value);
  if (!decimal.test(result)) return fail();
  return result;
}
function canonicalArray(source: ArrayEvidence, maxBytes = 65_536, maxPointers = 2048): unknown[] {
  if (source.rawJson === null || new TextEncoder().encode(source.rawJson).byteLength > maxBytes ||
      (source.rawStatus !== undefined && source.rawStatus !== 'source-row') || source.jsonNumberPaths.length > maxPointers) return fail();
  let raw: unknown;
  try { raw = JSON.parse(source.rawJson); } catch { return fail(); }
  if (!Array.isArray(raw) || JSON.stringify(raw) !== source.rawJson) return fail();
  return raw;
}

/** Full native tuples retain positional nulls and exact numeric source text.
 * The API permits trailing placeholders; do not impose length === 12.
 * https://docs.bitfinex.com/docs/rest-reading-the-api-documentation */
export function bitfinexTupleSource(source: ArrayEvidence): BitfinexTuple {
  const raw = canonicalArray(source);
  if (raw.length > 4096 || raw.some(value => value !== null && typeof value !== 'string' && typeof value !== 'boolean')) return fail();
  const pointers = new Set(source.jsonNumberPaths);
  if (pointers.size !== source.jsonNumberPaths.length) return fail();
  for (const path of pointers) {
    if (!/^\/(?:0|[1-9]\d*)$/.test(path)) return fail();
    const index = Number(path.slice(1));
    if (!Number.isSafeInteger(index) || !numericPositions.has(index) || index >= raw.length) return fail();
    numberText(raw[index]);
  }
  return raw as BitfinexTuple;
}

export function bitfinexTradeTimestamp(raw: readonly unknown[]): number {
  if (!Array.isArray(raw)) return fail();
  const milliseconds = BigInt(integer(raw[2]));
  if (milliseconds < BigInt(Date.UTC(2009, 0, 1)) || milliseconds > 8_640_000_000_000_000n) return fail();
  return Number(milliseconds);
}

export type BitfinexSpotMarket = {
  id: string;
  base: string;
  quote: string;
  canonicalBase: string;
  canonicalQuote: string;
  currencies: ReadonlyMap<string, string>;
  units: ReadonlyMap<string, string>;
};
function pairParts(pair: string): [string, string] {
  const parts = pair.includes(':') ? pair.split(':') : pair.length === 6 ? [pair.slice(0, 3), pair.slice(3)] : [];
  if (parts.length !== 2 || parts.some(part => !nativeCurrency.test(part)) || parts[0] === parts[1]) return fail();
  return parts as [string, string];
}
function pairList(raw: unknown): Set<string> {
  if (!Array.isArray(raw) || raw.length > 10_000) return fail();
  const result = new Set<string>();
  for (const value of raw) {
    const pair = text(value);
    pairParts(pair);
    if (result.has(pair)) return fail();
    result.add(pair);
  }
  return result;
}
function mapping(raw: unknown): Map<string, string> {
  if (!Array.isArray(raw) || raw.length > 10_000) return fail();
  const result = new Map<string, string>();
  for (const row of raw) {
    if (!Array.isArray(row) || row.length !== 2) return fail();
    const key = text(row[0]), value = text(row[1]);
    if (!nativeCurrency.test(key) || result.has(key)) return fail();
    result.set(key, value);
  }
  return result;
}

/** Structural resolution only: the collector preserves valid source rows even
 * when a unit is not yet supported by the economic parser. Symbol aliases and
 * measurement units are separate official configuration maps.
 * https://docs.bitfinex.com/reference/rest-public-conf */
export function resolveBitfinexMarket(config: readonly unknown[], symbol: string): BitfinexSpotMarket {
  if (!Array.isArray(config) || config.length !== 5) return fail();
  const exchange = pairList(config[0]), futures = pairList(config[1]), securities = pairList(config[2]);
  const currencies = mapping(config[3]), units = mapping(config[4]);
  const scope = symbol.split('/');
  if (scope.length !== 2 || scope.some(code => !currency.test(code)) || scope[0] === scope[1]) return fail();
  const matches: BitfinexSpotMarket[] = [];
  for (const pair of exchange) {
    const [base, quote] = pairParts(pair);
    const canonicalBase = (currencies.get(base) ?? base).toUpperCase();
    const canonicalQuote = (currencies.get(quote) ?? quote).toUpperCase();
    if (`${canonicalBase}/${canonicalQuote}` !== symbol) continue;
    // An exchange listing does not erase explicit derivative/securities proof.
    if (futures.has(pair) || securities.has(pair)) return fail();
    matches.push({ id: `t${pair}`, base, quote, canonicalBase, canonicalQuote, currencies, units });
  }
  if (matches.length !== 1) return fail();
  return matches[0];
}

export function resolveBitfinexCurrency(market: BitfinexSpotMarket, native: string): string {
  if (!nativeCurrency.test(native)) return fail();
  const code = (market.currencies.get(native) ?? native).toUpperCase();
  if (!currency.test(code)) return fail();
  return code;
}
function supportedUnit(market: BitfinexSpotMarket, native: string): void {
  // DOG was MegaDOGE, not a same-unit alias for DOGE. IOT also has documented
  // MegaIOTA units. Never infer multipliers from labels or rescale silently.
  // https://support.bitfinex.com/hc/en-us/articles/900001698946-MegaDOGE-MDOGE-Delisted
  if (native === 'DOG' || native === 'IOT' || market.units.has(native)) return fail();
}

export function bitfinexMarketProof(result: SpotHistoryResult): BitfinexSpotMarket {
  const evidence = result.bitfinexEvidence;
  if (!evidence || result.exchangeSlug !== 'bitfinex' || result.adapterId !== 'bitfinex' || result.scope.exchangeSlug !== 'bitfinex' ||
      evidence.market.config !== BITFINEX_CONFIG_KEYS || evidence.market.jsonNumberPaths.length !== 0) return fail();
  const market = resolveBitfinexMarket(canonicalArray(evidence.market, 524_288, 16_384), result.scope.symbol);
  supportedUnit(market, market.base); supportedUnit(market, market.quote);
  const request = evidence.request;
  if (request.method !== 'POST' || request.path !== `/v2/auth/r/trades/${market.id}/hist` || request.symbol !== market.id ||
      request.startTime !== result.requestedRange.startTime || request.endTime !== result.requestedRange.endTime ||
      request.limit !== 100 || request.sort !== -1) return fail();
  return market;
}

/** Amount sign is execution direction. Fee sign is preserved by the official
 * Reports implementation: a negative fee reduces proceeds. Negate only a
 * confirmed debit; positive credits need a separate ledger representation.
 * https://github.com/bitfinexcom/bfx-report-ui/pull/303 */
export function parseBitfinexSpotFill(raw: readonly unknown[], market: BitfinexSpotMarket): SpotLedgerFill {
  if (!Array.isArray(raw) || raw.length < 11 || raw.length > 4096 || raw[1] !== market.id || raw.slice(12).some(value => value !== null)) return fail();
  const tradeId = integer(raw[0]), orderId = integer(raw[3]);
  const type = raw[6];
  if (type !== null && (typeof type !== 'string' || !orderTypes.has(type.startsWith('EXCHANGE ') ? type.slice(9) : type))) return fail();
  if (raw[7] !== null && numberText(raw[7]).startsWith('-')) return fail();
  if (raw[8] !== null && raw[8] !== '1' && raw[8] !== '-1') return fail();
  if (raw.length > 11 && raw[11] !== null) integer(raw[11]);
  supportedUnit(market, market.base); supportedUnit(market, market.quote);
  const signedAmount = numberText(raw[4]), amount = signedAmount.startsWith('-') ? signedAmount.slice(1) : signedAmount;
  const price = numberText(raw[5]);
  ledgerDecimal(amount, true); ledgerDecimal(price, true); fillProduct(price, amount);
  const signedFee = numberText(raw[9]), fee = signedFee.startsWith('-') ? signedFee.slice(1) : signedFee;
  if (!signedFee.startsWith('-') && ledgerDecimal(fee, false) !== 0) return fail();
  ledgerDecimal(fee, false);
  const nativeFee = text(raw[10]);
  supportedUnit(market, nativeFee);
  const feeCurrency = resolveBitfinexCurrency(market, nativeFee);
  return { tradeId, orderId, time: bitfinexTradeTimestamp(raw), side: signedAmount.startsWith('-') ? 'sell' : 'buy',
    price, amount, cost: null, fee, feeCurrency };
}

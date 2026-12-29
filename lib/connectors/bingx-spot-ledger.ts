import type { SpotHistoryResult } from './spot-history';
import { spotLedgerSource, type SpotLedgerFill, type SpotLedgerSource } from './spot-ledger-records';
import { assertGrossConsistent, fail, ledgerDecimal } from './spot-ledger-values';

export const BINGX_TRADE_ID = /^(?:0|[1-9]\d{0,255})$/;
const currency = /^[A-Z0-9]{1,16}$/;
const decimal = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,4})?$/;
const fields = new Set(['symbol', 'id', 'orderId', 'price', 'qty', 'quoteQty', 'commission', 'commissionAsset', 'time', 'isBuyer', 'isMaker']);
const numericFields = new Set(['id', 'orderId', 'price', 'qty', 'quoteQty', 'commission', 'time']);
const marketNumbers = new Set(['minQty', 'maxQty', 'minNotional', 'maxNotional', 'maxMarketNotional', 'tickSize', 'stepSize']);
const marketIntegers = new Set(['status', 'timeOnline', 'offTime', 'maintainTime']);
const marketBooleans = new Set(['apiStateBuy', 'apiStateSell']);
const marketFields = new Set(['symbol', 'displayName', ...marketNumbers, ...marketIntegers, ...marketBooleans]);

// Checked 2026-09-29: exact assets in BingX's stock spot announcements, not an
// X/ON suffix rule. Their security accounting is outside this crypto ledger.
// https://bingxservice.zendesk.com/hc/en-001/articles/14053594182031
// https://bingxservice.zendesk.com/hc/es/articles/13156563712527
// https://bingx.com/en/support/articles/14754594276495
// https://bingx.com/en/price/spacex-xstocks
const tokenizedEquities = new Set(['MSTRON', 'TSLAON', 'CRCLON', 'AAPLON', 'NVDAON', 'GOOGLON', 'COINON', 'SPYON',
  'HOODON', 'METAON', 'AMZNON', 'MCDON', 'BABAON', 'QQQON', 'UNHON', 'SBETON', 'AVGOON', 'MSFTON', 'CSCOON',
  'PEPON', 'ACNON', 'MAON', 'LLYON', 'PLTRON', 'ABTON', 'NFLXON',
  'SPYX', 'TSLAX', 'CRCLX', 'NVDAX', 'AAPLX', 'MSTRX', 'COINX', 'HOODX', 'METAX', 'GOOGLX', 'SLVON', 'SPCXX']);

function text(raw: SpotLedgerSource, key: string): string {
  const value = raw[key];
  if (!Object.hasOwn(raw, key) || typeof value !== 'string' || !value || value.length > 256 || /\p{C}/u.test(value)) return fail();
  return value;
}
function integer(raw: SpotLedgerSource, key: string): string {
  const value = text(raw, key);
  if (!BINGX_TRADE_ID.test(value)) return fail();
  return value;
}
function numberText(raw: SpotLedgerSource, key: string): string {
  const value = text(raw, key);
  if (!decimal.test(value)) return fail();
  return value;
}

/** No normalized Number may replace the native integer millisecond token. */
export function bingxRecordTimestamp(raw: SpotLedgerSource): number {
  const value = BigInt(integer(raw, 'time'));
  if (value < BigInt(Date.UTC(2009, 0, 1)) || value > 8_640_000_000_000_000n) return fail();
  return Number(value);
}

export function bingxSpotSource(row: Parameters<typeof spotLedgerSource>[0]): SpotLedgerSource {
  if (row.rawJson === null || new TextEncoder().encode(row.rawJson).byteLength > 65_536 || row.jsonNumberPaths.length > 2048) return fail();
  const raw = spotLedgerSource(row);
  if (row.jsonNumberPaths.some(pointer => !numericFields.has(pointer.slice(1)))) return fail();
  return raw;
}

export type BingxSpotMarket = { symbol: string; base: string; quote: string };

/** Bind the native public BASE-QUOTE symbol. displayName is presentation only;
 * current online/buy/sell flags do not negate a historical spot execution.
 * https://bingx-api.github.io/docs-v3/#/en/Spot/Market%20Data/Spot%20trading%20symbols */
export function bingxMarketProof(result: SpotHistoryResult): BingxSpotMarket {
  const evidence = result.bingxEvidence;
  if (result.exchangeSlug !== 'bingx' || result.adapterId !== 'bingx' || result.scope.exchangeSlug !== 'bingx' || !evidence) return fail();
  const source = evidence.market;
  if (source.rawJson === null || new TextEncoder().encode(source.rawJson).byteLength > 65_536 || source.jsonNumberPaths.length > 2048) return fail();
  const raw = spotLedgerSource({ ...source, rawStatus: 'source-row' });
  for (const [key, value] of Object.entries(raw)) {
    if (!marketFields.has(key)) return fail();
    // Current public rows use -1 for an operational notional limit. These are
    // source metadata, not execution amounts or evidence of non-spot trading.
    if (marketNumbers.has(key) && (typeof value !== 'string' || value.length > 256 || !decimal.test(value))) return fail();
    if (marketIntegers.has(key) && (typeof value !== 'string' || !BINGX_TRADE_ID.test(value))) return fail();
    if (marketBooleans.has(key) && typeof value !== 'boolean') return fail();
    if ((key === 'symbol' || key === 'displayName') && (typeof value !== 'string' || value.length > 256 || /\p{C}/u.test(value))) return fail();
  }
  if (source.jsonNumberPaths.some(pointer => !marketNumbers.has(pointer.slice(1)) && !marketIntegers.has(pointer.slice(1)))) return fail();
  const symbol = text(raw, 'symbol'), parts = symbol.split('-');
  if (parts.length !== 2 || parts.some(code => !currency.test(code) || tokenizedEquities.has(code)) || parts[0] === parts[1] ||
      source.symbol !== symbol || result.scope.symbol !== `${parts[0]}/${parts[1]}`) return fail();
  const request = evidence.request;
  if (request.method !== 'GET' || request.path !== '/openApi/spot/v1/trade/myTrades' || request.symbol !== symbol || request.limit !== 100 ||
      request.startTime !== result.requestedRange.startTime || request.endTime !== result.requestedRange.endTime) return fail();
  return { symbol, base: parts[0], quote: parts[1] };
}

/** Acceptance inference: the official REST example reports negative commission
 * and BingX explains ordinary spot fees as deductions from the received asset.
 * Neither source establishes all positive values as expenses. Never abs them,
 * invent the currency, or substitute a fee rate for the actual source amount.
 * https://bingx-api.github.io/docs-v3/#/en/Spot/Trades%20Endpoints/Query%20transaction%20details
 * https://bingx.com/en/learn/article/what-are-bingx-spot-trading-fees-for-makers-and-takers */
export function parseBingxSpotFill(raw: SpotLedgerSource, market: BingxSpotMarket): SpotLedgerFill {
  if (Object.keys(raw).some(key => !fields.has(key)) || raw.symbol !== market.symbol || typeof raw.isBuyer !== 'boolean' || typeof raw.isMaker !== 'boolean') return fail();
  const tradeId = integer(raw, 'id'), orderId = integer(raw, 'orderId');
  const price = numberText(raw, 'price'), amount = numberText(raw, 'qty'), cost = numberText(raw, 'quoteQty');
  ledgerDecimal(price, true); ledgerDecimal(amount, true); ledgerDecimal(cost, true);
  assertGrossConsistent(price, amount, cost);
  const signedFee = numberText(raw, 'commission'), fee = signedFee.startsWith('-') ? signedFee.slice(1) : signedFee;
  if (!signedFee.startsWith('-') && ledgerDecimal(fee, false) !== 0) return fail();
  const feeValue = ledgerDecimal(fee, false);
  const feeCurrency = text(raw, 'commissionAsset');
  if (!currency.test(feeCurrency) || tokenizedEquities.has(feeCurrency) ||
      (feeValue !== 0 && feeCurrency !== (raw.isBuyer ? market.base : market.quote))) return fail();
  return { tradeId, orderId, time: bingxRecordTimestamp(raw), side: raw.isBuyer ? 'buy' : 'sell', price, amount, cost, fee, feeCurrency };
}

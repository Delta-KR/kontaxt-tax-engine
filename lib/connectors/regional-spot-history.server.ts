import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import {
  REGIONAL_SPOT_HISTORY_CAPABILITIES, REGIONAL_SPOT_HISTORY_MAX_RECORDS,
  REGIONAL_SPOT_HISTORY_MAX_BYTES, REGIONAL_SPOT_HISTORY_VERSION,
  regionalSpotHistoryRequestSchema, regionalSpotHistoryRecordSchema, regionalSpotHistoryResultSchema, regionalSpotHistoryTimeRange,
  type RegionalSpotHistoryProvider, type RegionalSpotHistoryRecord,
  type RegionalSpotHistoryRequest, type RegionalSpotHistoryResult,
} from './regional-spot-history';

// Public official schemas checked 2026-09-09; only these fixed GET paths are reachable.
// MAX: https://max-api.maicoin.com/api/doc/external/v3
// OKJ: https://dev.okj.com/apidoc/v5/en/
// HashKey HK: https://docs.hashkey.com/hk/en/index.html
// Bit2Me is deliberately absent: nonce units and key eligibility remain unresolved.
const PROVIDERS = {
  'max-exchange': { origin: 'https://max-api.maicoin.com', history: '/api/v3/wallet/spot/trades', markets: '/api/v3/markets' },
  'okcoin-japan': { origin: 'https://api.okj.com', history: '/api/v5/trade/fills-history', markets: '/api/v5/public/instruments' },
  'hashkey-exchange': { origin: 'https://api-pro.hashkey.com', history: '/api/v1/account/trades', markets: '/api/v1/exchangeInfo' },
} as const;
type Failure = 'input' | 'range' | 'retention' | 'market' | 'timeout' | 'rate-limit' | 'auth' | 'response' | 'transport';
const errorMessages: Record<Failure, string> = {
  input: '거래소·거래쌍·조회 전용 키와 API 사용 조건 확인 항목을 다시 확인해 주세요.',
  range: '조회 기간은 지난 날짜로 지정해 주세요. MAX·OKJ는 최대 31일, HashKey 홍콩은 최대 28일이며 한국 시간을 기준으로 해요.',
  retention: '거래소 API의 조회 기간을 벗어났어요. OKJ는 최근 89일, HashKey 홍콩은 최근 28일 안의 날짜를 지정해 주세요.',
  market: '거래소에서 해당 현물 거래쌍을 확인하지 못했어요. 자산과 결제 통화 표기를 확인해 주세요.',
  timeout: '거래소 응답 시간이 길어 조회를 멈췄어요. 잠시 후 다시 시도해 주세요.',
  'rate-limit': '거래소 조회 한도에 도달했어요. 잠시 후 다시 시도해 주세요.',
  auth: '거래소 인증에 실패했어요. API 키·조회 권한·허용 IP·계정 사용 조건을 확인해 주세요.',
  response: '거래소 응답 형식이나 크기를 확인하지 못했어요. 원본 파일로 내역을 준비하거나 잠시 후 다시 시도해 주세요.',
  transport: '거래소와 연결하지 못했어요. 잠시 후 다시 시도해 주세요.',
};
export class RegionalSpotHistoryReadError extends Error {
  constructor(readonly code: Failure, readonly retryAt?: number) {
    super(errorMessages[code]); this.name = 'RegionalSpotHistoryReadError';
  }
}
export interface RegionalSpotHistoryDependencies {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget?: (provider: string) => Promise<{ ok: boolean; reset?: number }>;
}
// Nonces must not repeat when two requests arrive in one millisecond. This state
// contains no account identifiers or credentials, and survives only this process.
let lastMaxNonce = 0;
class ExactNumber { constructor(readonly source: string) {} }
type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof ExactNumber);
function exactJson(text: string): unknown {
  let tokens = 0;
  try {
    return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
      if (++tokens > 200_000 || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new RegionalSpotHistoryReadError('response');
      if (typeof value !== 'number') return value;
      // Node 22's source token is mandatory; Number -> String would corrupt IDs.
      if (!context?.source || context.source.length > 256) throw new RegionalSpotHistoryReadError('response');
      return new ExactNumber(context.source);
    });
  } catch { throw new RegionalSpotHistoryReadError('response'); }
}
function textValue(value: unknown): string {
  const text = value instanceof ExactNumber ? value.source : value;
  if (typeof text !== 'string' || !text.length || text.length > 256 || /[\u0000-\u001f\u007f]/.test(text)) throw new RegionalSpotHistoryReadError('response');
  return text;
}
function integer(value: unknown): number {
  const text = textValue(value);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new RegionalSpotHistoryReadError('response');
  return Number(text);
}
function decimal(value: unknown): string {
  const text = textValue(value);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/.test(text)) throw new RegionalSpotHistoryReadError('response');
  return text;
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new RegionalSpotHistoryReadError('timeout'));
    if (signal.aborted) { void promise.catch(() => undefined); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then((value) => { signal.removeEventListener('abort', abort); resolve(value); },
      (error) => { signal.removeEventListener('abort', abort); reject(error); });
  });
}
function retryAt(response: Response, now: number): number | undefined {
  const value = response.headers.get('retry-after');
  if (!value || !/^\d{1,6}$/.test(value)) return undefined;
  return now + Math.min(Number(value), 86_400) * 1000;
}
async function responseJson(response: Response, limit: number, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get('content-length');
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if ((length && (!/^\d+$/.test(length) || Number(length) > limit)) ||
      (mime && mime !== 'application/json' && !mime.endsWith('+json')) || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new RegionalSpotHistoryReadError('response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const part = await bounded(reader.read(), signal);
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > limit) throw new RegionalSpotHistoryReadError('response');
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    return exactJson(text);
  } finally { void reader.cancel().catch(() => undefined); }
}

function responseRows(provider: RegionalSpotHistoryProvider, response: unknown, markets: boolean): unknown[] {
  let rows = response;
  if (provider === 'okcoin-japan') {
    if (!isObject(response) || integer(response.code) !== 0) throw new RegionalSpotHistoryReadError('response');
    rows = response.data;
  } else if (provider === 'hashkey-exchange' && markets) {
    if (!isObject(response) || response.site !== 'hk') throw new RegionalSpotHistoryReadError('market');
    // Only the spot symbols collection; contracts/options are separate products.
    rows = response.symbols;
  }
  if (!Array.isArray(rows) || rows.length > (markets ? 20_000 : REGIONAL_SPOT_HISTORY_MAX_RECORDS)) {
    throw new RegionalSpotHistoryReadError('response');
  }
  return rows;
}
const SOURCE_KEYS = {
  'max-exchange': ['id', 'order_id', 'wallet_type', 'price', 'volume', 'funds', 'market', 'market_name', 'side', 'fee', 'fee_currency', 'fee_discounted', 'self_trade_bid_fee', 'self_trade_bid_fee_currency', 'self_trade_bid_fee_discounted', 'self_trade_bid_order_id', 'liquidity', 'created_at'],
  'okcoin-japan': ['instType', 'instId', 'tradeId', 'ordId', 'billId', 'subType', 'fillPx', 'fillSz', 'side', 'execType', 'feeCcy', 'fee', 'ts', 'fillTime', 'feeRate'],
  'hashkey-exchange': ['id', 'ticketId', 'symbol', 'symbolName', 'orderId', 'price', 'qty', 'commission', 'commissionAsset', 'time', 'isBuyer', 'isMaker', 'fee', 'feeCoinId', 'feeAmount', 'feeSupplementaryAmount', 'makerRebate', 'accountId', 'hskDeduct', 'hskDeductPrice'],
} as const;
const HASHKEY_FEE_KEYS = ['feeCoinId', 'feeCoinName', 'fee', 'originFee', 'originCoinId', 'originCoinName'];
function sourceRow(row: JsonObject, provider: RegionalSpotHistoryProvider, input: RegionalSpotHistoryRequest, position: number): RegionalSpotHistoryRecord {
  const original: JsonObject = Object.create(null);
  const jsonNumberPaths: string[] = [];
  function scalar(value: unknown, path: string): unknown {
    if (value !== null && typeof value === 'object' && !(value instanceof ExactNumber)) throw new RegionalSpotHistoryReadError('response');
    const sourceText = value instanceof ExactNumber ? value.source : value;
    if (typeof sourceText === 'string' && (sourceText.length > 256 || /[\u0000-\u001f\u007f]/.test(sourceText) ||
        Object.values(input.credentials).some((credential) => credential && sourceText.includes(credential)))) throw new RegionalSpotHistoryReadError('response');
    if (value instanceof ExactNumber) jsonNumberPaths.push(path);
    return sourceText;
  }
  for (const key of SOURCE_KEYS[provider]) {
    if (!Object.hasOwn(row, key)) continue;
    if (provider === 'hashkey-exchange' && key === 'fee' && isObject(row.fee)) {
      const selected: JsonObject = Object.create(null);
      for (const nested of HASHKEY_FEE_KEYS) if (Object.hasOwn(row.fee, nested)) selected[nested] = scalar(row.fee[nested], `/fee/${nested}`);
      original.fee = selected;
    } else original[key] = scalar(row[key], `/${key}`);
  }
  function fee(source: JsonObject, key: string, currencyKey: string | null, sourceField: string,
    semantics: RegionalSpotHistoryRecord['fees'][number]['semantics'] = 'component-unverified') {
    return {
      sourceField, cost: source[key] == null ? null : decimal(source[key]),
      currency: currencyKey && source[currencyKey] != null ? textValue(source[currencyKey]) : null, semantics,
    };
  }
  let id: string, orderId: string, timestamp: number, side: RegionalSpotHistoryRecord['side'];
  let price: string, amount: string, cost: string | null, accountId: string | null = null;
  let fees: RegionalSpotHistoryRecord['fees'];
  if (provider === 'max-exchange') {
    if (row.wallet_type !== 'spot' || !['bid', 'ask', 'self-trade'].includes(String(row.side))) throw new RegionalSpotHistoryReadError('response');
    id = textValue(row.id); orderId = textValue(row.order_id); timestamp = integer(row.created_at);
    side = row.side === 'bid' ? 'buy' : row.side === 'ask' ? 'sell' : 'self-trade';
    price = decimal(row.price); amount = decimal(row.volume); cost = decimal(row.funds);
    fees = [fee(row, 'fee', 'fee_currency', 'fee', 'charge')];
    if (side === 'self-trade') {
      // The official schema permits null, including the additional bid order ID.
      if (row.self_trade_bid_order_id != null) textValue(row.self_trade_bid_order_id);
      fees.push(fee(row, 'self_trade_bid_fee', 'self_trade_bid_fee_currency', 'self_trade_bid_fee', 'charge'));
    }
  } else if (provider === 'okcoin-japan') {
    if (row.instType !== 'SPOT' || (row.side !== 'buy' && row.side !== 'sell')) throw new RegionalSpotHistoryReadError('response');
    // billId is the account ledger identity/cursor; tradeId remains in raw evidence.
    id = textValue(row.billId); orderId = textValue(row.ordId); timestamp = integer(row.fillTime); side = row.side;
    price = decimal(row.fillPx); amount = decimal(row.fillSz); cost = null;
    fees = [fee(row, 'fee', 'feeCcy', 'fee', 'charge-negative-rebate-positive')];
  } else {
    if (typeof row.isBuyer !== 'boolean') throw new RegionalSpotHistoryReadError('response');
    id = textValue(row.id); orderId = textValue(row.orderId); accountId = textValue(row.accountId);
    timestamp = integer(row.time); side = row.isBuyer ? 'buy' : 'sell';
    price = decimal(row.price); amount = decimal(row.qty); cost = null;
    fees = [fee(row, 'commission', 'commissionAsset', 'commission')];
    for (const [key, coin] of [['feeAmount', 'feeCoinId'], ['feeSupplementaryAmount', null], ['makerRebate', null]] as const) {
      if (Object.hasOwn(row, key)) fees.push(fee(row, key, coin, key));
    }
    if (isObject(row.fee)) {
      fees.push(fee(row.fee, 'fee', 'feeCoinId', 'fee.fee'));
      if (Object.hasOwn(row.fee, 'originFee')) fees.push(fee(row.fee, 'originFee', 'originCoinId', 'fee.originFee'));
    } else if (row.fee != null) throw new RegionalSpotHistoryReadError('response');
  }
  return {
    row: position, id, orderId, accountId, timestamp, symbol: input.symbol, side, price, amount, cost, fees,
    feeStatus: 'source-components-not-totalled', normalization: 'source-fields-unverified',
    rawStatus: 'source-row', rawJson: JSON.stringify(original), jsonNumberPaths,
  };
}

/** A single documented spot page; no trading, withdrawal, account mutation or tax import. */
export async function readRegionalSpotHistoryRaw(raw: unknown, dependencies: RegionalSpotHistoryDependencies = {}): Promise<RegionalSpotHistoryResult> {
  const checked = regionalSpotHistoryRequestSchema.safeParse(raw);
  if (!checked.success) throw new RegionalSpotHistoryReadError('input');
  const input = checked.data;
  const provider = input.exchangeSlug;
  const config = PROVIDERS[provider];
  const now = dependencies.now ?? Date.now;
  const requestedAt = now();
  const range = regionalSpotHistoryTimeRange(input, requestedAt);
  if (!range) throw new RegionalSpotHistoryReadError('range');
  const { historyDays } = REGIONAL_SPOT_HISTORY_CAPABILITIES[provider];
  if (historyDays !== null && range.startTime < requestedAt - historyDays * 86_400_000) throw new RegionalSpotHistoryReadError('retention');
  const signal = AbortSignal.any([AbortSignal.timeout(25_000), ...(dependencies.signal ? [dependencies.signal] : [])]);
  const [base, quote] = input.symbol.split('/');
  const nativeSymbol = provider === 'max-exchange' ? `${base}${quote}`.toLowerCase()
    : provider === 'okcoin-japan' ? `${base}-${quote}` : `${base}${quote}`;
  async function get(path: string, params: Record<string, string | number>, authenticated: boolean, markets = false) {
    if (signal.aborted) throw new RegionalSpotHistoryReadError('timeout');
    if (dependencies.requestBudget) {
      const budget = await bounded(dependencies.requestBudget(`direct:${provider}`), signal);
      if (!budget.ok) throw new RegionalSpotHistoryReadError('rate-limit', budget.reset);
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    const values = { ...params };
    const time = now();
    if (!Number.isSafeInteger(time) || time < requestedAt) throw new RegionalSpotHistoryReadError('response');
    if (authenticated && provider === 'max-exchange') {
      const nonce = Math.max(time, lastMaxNonce + 1);
      if (nonce - time > 5000) throw new RegionalSpotHistoryReadError('rate-limit');
      lastMaxNonce = nonce;
      values.nonce = nonce;
      const payload = Buffer.from(JSON.stringify({ ...values, path })).toString('base64');
      headers['X-MAX-ACCESSKEY'] = input.credentials.apiKey;
      headers['X-MAX-PAYLOAD'] = payload;
      headers['X-MAX-SIGNATURE'] = createHmac('sha256', input.credentials.secret).update(payload).digest('hex');
      headers['X-Sub-Account'] = 'main';
    } else if (authenticated && provider === 'hashkey-exchange') {
      values.timestamp = time; values.recvWindow = 5000;
      headers['X-APIKEY'] = input.credentials.apiKey;
    }
    let query = new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)])).toString();
    if (authenticated && provider === 'hashkey-exchange') {
      query += `&signature=${createHmac('sha256', input.credentials.secret).update(query).digest('hex')}`;
    } else if (authenticated && provider === 'okcoin-japan') {
      const timestamp = new Date(time).toISOString();
      headers['OK-ACCESS-KEY'] = input.credentials.apiKey;
      headers['OK-ACCESS-PASSPHRASE'] = input.credentials.password!;
      headers['OK-ACCESS-TIMESTAMP'] = timestamp;
      headers['OK-ACCESS-SIGN'] = createHmac('sha256', input.credentials.secret).update(`${timestamp}GET${path}${query ? `?${query}` : ''}`).digest('base64');
    }
    const url = `${config.origin}${path}${query ? `?${query}` : ''}`;
    // Signed URLs must bypass Next fetch tracing; public metadata retains its 8 MiB budget.
    const fetcher = dependencies.fetch ?? (authenticated ? fetchSourceHttps : globalThis.fetch);
    const response = await bounded(fetcher(url, { method: 'GET', headers, cache: 'no-store', redirect: 'error', signal }), signal);
    if (response.redirected || (response.url && (new URL(response.url).origin !== config.origin || new URL(response.url).pathname !== path))) {
      void response.body?.cancel().catch(() => undefined);
      throw new RegionalSpotHistoryReadError('transport');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 429 || response.status === 418) throw new RegionalSpotHistoryReadError('rate-limit', retryAt(response, now()));
      if (response.status === 401 || response.status === 403) throw new RegionalSpotHistoryReadError('auth');
      throw new RegionalSpotHistoryReadError('transport');
    }
    return responseJson(response, markets ? 8 * 1024 * 1024 : REGIONAL_SPOT_HISTORY_MAX_BYTES, signal);
  }
  try {
    const marketParams: Record<string, string> = provider === 'okcoin-japan' ? { instType: 'SPOT', instId: nativeSymbol }
      : provider === 'hashkey-exchange' ? { symbol: nativeSymbol, site: 'HK' } : {};
    const markets = responseRows(provider, await get(config.markets, marketParams, false, true), true);
    const matches = markets.filter((row) => {
      if (!isObject(row)) return false;
      if (provider === 'max-exchange') return row.id === nativeSymbol && row.base_unit === base.toLowerCase() && row.quote_unit === quote.toLowerCase();
      if (provider === 'okcoin-japan') return row.instId === nativeSymbol && row.instType === 'SPOT' && row.baseCcy === base && row.quoteCcy === quote;
      return row.symbol === nativeSymbol && row.baseAsset === base && row.quoteAsset === quote;
    });
    if (matches.length !== 1) throw new RegionalSpotHistoryReadError('market');
    const params: Record<string, string | number> = provider === 'max-exchange'
      ? { market: nativeSymbol, timestamp: range.startTime, order: 'asc', limit: REGIONAL_SPOT_HISTORY_MAX_RECORDS }
      : provider === 'okcoin-japan'
        ? { instType: 'SPOT', instId: nativeSymbol, begin: range.startTime, end: range.endTime, limit: REGIONAL_SPOT_HISTORY_MAX_RECORDS }
        : { symbol: nativeSymbol, startTime: range.startTime, endTime: range.endTime, limit: REGIONAL_SPOT_HISTORY_MAX_RECORDS };
    const rows = responseRows(provider, await get(config.history, params, true), false);
    const records: RegionalSpotHistoryRecord[] = [];
    const identities = new Set<string>();
    let recordsOutsideRange = 0;
    for (const [position, row] of rows.entries()) {
      const symbolKey = provider === 'max-exchange' ? 'market' : provider === 'okcoin-japan' ? 'instId' : 'symbol';
      if (!isObject(row) || row[symbolKey] !== nativeSymbol) throw new RegionalSpotHistoryReadError('response');
      const record = sourceRow(row, provider, input, position);
      const identity = JSON.stringify([record.accountId, record.id]);
      if (identities.has(identity)) throw new RegionalSpotHistoryReadError('response');
      identities.add(identity);
      // Validate outside-range rows too; never silently omit malformed source data.
      if (!regionalSpotHistoryRecordSchema.safeParse(record).success) throw new RegionalSpotHistoryReadError('response');
      if (record.timestamp < range.startTime || record.timestamp > range.endTime) recordsOutsideRange++;
      else records.push(record);
    }
    const { credentials: _credentials, readOnlyConfirmation: _confirmation, accessConfirmation: _access, ownerId, ...scope } = input;
    const result = regionalSpotHistoryResultSchema.parse({
      schemaVersion: 1, ownerId, exchangeSlug: provider, adapterId: `direct:${provider}`, adapterVersion: REGIONAL_SPOT_HISTORY_VERSION,
      credentialFingerprint: createHash('sha256').update(JSON.stringify([ownerId, provider, input.credentials.apiKey])).digest('hex'),
      scope, requestedRange: range, requestedAt: new Date(requestedAt).toISOString(), fetchedAt: new Date(now()).toISOString(),
      status: 'single-page', coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only',
      economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers',
      recordsReceived: rows.length, recordsOutsideRange, records,
    });
    if (Buffer.byteLength(JSON.stringify(result)) > REGIONAL_SPOT_HISTORY_MAX_BYTES) throw new RegionalSpotHistoryReadError('response');
    return result;
  } catch (error) {
    if (error instanceof RegionalSpotHistoryReadError) throw error;
    if (signal.aborted) throw new RegionalSpotHistoryReadError('timeout');
    if (error instanceof HttpsSourceTransportError) throw new RegionalSpotHistoryReadError(error.code === 'timeout' ? 'timeout' : error.code === 'size' ? 'response' : 'transport');
    // Causes and exchange messages may contain signed URLs/credentials.
    throw new RegionalSpotHistoryReadError('response');
  }
}

import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import {
  DIRECT_SPOT_HISTORY_MAX_RECORDS, DIRECT_SPOT_HISTORY_MAX_RESULT_BYTES, DIRECT_SPOT_HISTORY_VERSION,
  directSpotHistoryRequestSchema, directSpotHistoryResultSchema, directSpotHistoryTimeRange,
  type DirectSpotHistoryProvider, type DirectSpotHistoryRecord, type DirectSpotHistoryRequest, type DirectSpotHistoryResult,
} from './direct-spot-history.types';

// Official account-history contracts checked 2026-09-09. These are source reads,
// with one page and no account, economic or complete-history validation.
// https://www.binance.tr/apidocs/#account-trade-list-signed
// https://www.binance.th/api-docs/en/#account-trade-list
// https://ourbitdevelop.github.io/apidocs/spot_v3_en/#account-trade-list
// https://pionex-doc.gitbook.io/apidocs/restful/orders/get-fills
// https://pionex-doc.gitbook.io/apidocs/restful/general/authentication
const PROVIDERS = {
  'binance-tr': { origin: 'https://www.binance.tr', history: '/open/v1/orders/trades', markets: '/open/v1/common/symbols', keyHeader: 'X-MBX-APIKEY', separator: '_' },
  'binance-th': { origin: 'https://api.binance.th', history: '/api/v1/userTrades', markets: '/api/v1/exchangeInfo', keyHeader: 'X-MBX-APIKEY', separator: '' },
  ourbit: { origin: 'https://api.ourbit.com', history: '/api/v3/myTrades', markets: '/api/v3/exchangeInfo', keyHeader: 'X-OURBIT-APIKEY', separator: '' },
  pionex: { origin: 'https://api.pionex.com', history: '/api/v1/trade/fills', markets: '/api/v1/common/symbols', keyHeader: 'PIONEX-KEY', separator: '_' },
} as const;
type Failure = 'input' | 'range' | 'retention' | 'market' | 'timeout' | 'rate-limit' | 'auth' | 'response' | 'transport';
const errorMessages: Record<Failure, string> = {
  input: '거래소·거래쌍·조회 전용 키 확인 항목을 다시 확인해 주세요.',
  range: '조회 기간은 지난 날짜로 최대 31일을 지정해 주세요. 날짜는 한국 시간을 기준으로 해요.',
  retention: 'Ourbit API는 최근 한 달 내역만 조회할 수 있어요. 이 연결은 최근 28일 안의 날짜를 받아요. 이전 내역은 CSV로 준비해 주세요.',
  market: '거래소에서 해당 현물 거래쌍을 확인하지 못했어요. 자산과 결제 통화 표기를 확인해 주세요.',
  timeout: '거래소 응답 시간이 길어 조회를 멈췄어요. 잠시 후 다시 시도해 주세요.',
  'rate-limit': '거래소 조회 한도에 도달했어요. 잠시 후 다시 시도해 주세요.',
  auth: '거래소 인증에 실패했어요. API 키·조회 권한·허용 IP·기기 시간을 확인해 주세요.',
  response: '거래소 응답 형식이나 크기를 확인하지 못했어요. 원본 파일로 내역을 준비하거나 잠시 후 다시 시도해 주세요.',
  transport: '거래소와 연결하지 못했어요. 잠시 후 다시 시도해 주세요.',
};
export class DirectSpotHistoryReadError extends Error {
  constructor(readonly code: Failure, readonly retryAt?: number) {
    super(errorMessages[code]); this.name = 'DirectSpotHistoryReadError';
  }
}
export interface DirectSpotHistoryDependencies {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget?: (provider: string) => Promise<{ ok: boolean; reset?: number }>;
}

class ExactNumber { constructor(readonly source: string) {} }
type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof ExactNumber);
function exactJson(text: string): unknown {
  let tokens = 0;
  try {
    return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
      if (++tokens > 200_000 || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new DirectSpotHistoryReadError('response');
      if (typeof value !== 'number') return value;
      // Node 22's source token is mandatory; Number -> String would corrupt IDs.
      if (!context?.source || context.source.length > 256) throw new DirectSpotHistoryReadError('response');
      return new ExactNumber(context.source);
    });
  } catch { throw new DirectSpotHistoryReadError('response'); }
}
function textValue(value: unknown): string {
  const text = value instanceof ExactNumber ? value.source : value;
  if (typeof text !== 'string' || !text.length || text.length > 256 || /[\u0000-\u001f\u007f]/.test(text)) throw new DirectSpotHistoryReadError('response');
  return text;
}
function integer(value: unknown): number {
  const text = textValue(value);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new DirectSpotHistoryReadError('response');
  return Number(text);
}
function decimal(value: unknown): string {
  const text = textValue(value);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/.test(text)) throw new DirectSpotHistoryReadError('response');
  return text;
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DirectSpotHistoryReadError('timeout'));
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
    throw new DirectSpotHistoryReadError('response');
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
      if (bytes > limit) throw new DirectSpotHistoryReadError('response');
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    return exactJson(text);
  } finally { void reader.cancel().catch(() => undefined); }
}

function responseRows(provider: DirectSpotHistoryProvider, response: unknown, markets: boolean): unknown[] {
  let rows: unknown;
  if (provider === 'binance-tr') {
    if (!isObject(response) || integer(response.code) !== 0 || !isObject(response.data)) throw new DirectSpotHistoryReadError('response');
    rows = response.data.list;
  } else if (provider === 'pionex') {
    if (!isObject(response) || response.result !== true || !isObject(response.data)) throw new DirectSpotHistoryReadError('response');
    rows = response.data[markets ? 'symbols' : 'fills'];
  } else if (markets) {
    // Ourbit's official example shows one symbol object; its table also documents the envelope.
    rows = isObject(response) && Array.isArray(response.symbols) ? response.symbols
      : provider === 'ourbit' && isObject(response) && typeof response.symbol === 'string' ? [response] : undefined;
  } else rows = response;
  if (!Array.isArray(rows) || rows.length > (markets ? 20_000 : DIRECT_SPOT_HISTORY_MAX_RECORDS)) throw new DirectSpotHistoryReadError('response');
  return rows;
}

function sourceRow(row: JsonObject, provider: DirectSpotHistoryProvider, input: DirectSpotHistoryRequest, position: number): DirectSpotHistoryRecord {
  const pionex = provider === 'pionex';
  const keys = pionex
    ? ['id', 'orderId', 'symbol', 'side', 'role', 'price', 'size', 'fee', 'feeCoin', 'timestamp']
    : ['symbol', provider === 'binance-tr' ? 'tradeId' : 'id', 'orderId', 'price', 'qty', 'quoteQty', 'commission', 'commissionAsset', 'time', 'isBuyer', 'isMaker', 'isBestMatch', 'isSelfTrade'];
  const original: JsonObject = Object.create(null);
  const jsonNumberPaths: string[] = [];
  for (const key of keys) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    if (value !== null && typeof value === 'object' && !(value instanceof ExactNumber)) throw new DirectSpotHistoryReadError('response');
    const sourceText = value instanceof ExactNumber ? value.source : value;
    if (typeof sourceText === 'string' && (sourceText.length > 256 || Object.values(input.credentials).some((credential) => sourceText.includes(credential)))) throw new DirectSpotHistoryReadError('response');
    if (value instanceof ExactNumber) { original[key] = value.source; jsonNumberPaths.push(`/${key}`); }
    else original[key] = value;
  }
  let side: 'buy' | 'sell';
  if (pionex) {
    if (row.side !== 'BUY' && row.side !== 'SELL') throw new DirectSpotHistoryReadError('response');
    side = row.side === 'BUY' ? 'buy' : 'sell';
  } else if (provider === 'binance-tr') {
    const value = integer(row.isBuyer);
    if (value !== 0 && value !== 1) throw new DirectSpotHistoryReadError('response');
    side = value === 1 ? 'buy' : 'sell';
  } else {
    if (typeof row.isBuyer !== 'boolean') throw new DirectSpotHistoryReadError('response');
    side = row.isBuyer ? 'buy' : 'sell';
  }
  return {
    row: position, id: textValue(row[provider === 'binance-tr' ? 'tradeId' : 'id']), orderId: textValue(row.orderId),
    timestamp: integer(row[pionex ? 'timestamp' : 'time']), symbol: input.symbol, side,
    price: decimal(row.price), amount: decimal(row[pionex ? 'size' : 'qty']),
    cost: pionex ? null : decimal(row.quoteQty),
    fees: [{ currency: textValue(row[pionex ? 'feeCoin' : 'commissionAsset']), cost: decimal(row[pionex ? 'fee' : 'commission']) }],
    normalization: 'source-fields-unverified', rawStatus: 'source-row', rawJson: JSON.stringify(original), jsonNumberPaths,
  };
}

/** Only fixed GET endpoints are reachable; no trading, withdrawals, URLs or extra params. */
export async function readDirectSpotHistoryRaw(raw: unknown, dependencies: DirectSpotHistoryDependencies = {}): Promise<DirectSpotHistoryResult> {
  const checked = directSpotHistoryRequestSchema.safeParse(raw);
  if (!checked.success) throw new DirectSpotHistoryReadError('input');
  const input = checked.data;
  const provider = input.exchangeSlug;
  const config = PROVIDERS[provider];
  const now = dependencies.now ?? Date.now;
  const requestedAt = now();
  const range = directSpotHistoryTimeRange(input, requestedAt);
  if (!range) throw new DirectSpotHistoryReadError('range');
  // "Past 1 month" is not an exact 30/31-day guarantee. Restrict to its shortest
  // calendar length and state the connector's stricter 28-day boundary explicitly.
  if (provider === 'ourbit' && range.startTime < requestedAt - 28 * 86_400_000) throw new DirectSpotHistoryReadError('retention');
  const signal = AbortSignal.any([AbortSignal.timeout(25_000), ...(dependencies.signal ? [dependencies.signal] : [])]);
  const [base, quote] = input.symbol.split('/');
  const nativeSymbol = [base, quote].join(config.separator);
  async function get(path: string, params: Record<string, string>, authenticated: boolean, markets = false) {
    if (signal.aborted) throw new DirectSpotHistoryReadError('timeout');
    if (dependencies.requestBudget) {
      const budget = await bounded(dependencies.requestBudget(`direct:${provider}`), signal);
      if (!budget.ok) throw new DirectSpotHistoryReadError('rate-limit', budget.reset);
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (authenticated || provider === 'binance-th') headers[config.keyHeader] = input.credentials.apiKey;
    const values = { ...params };
    if (authenticated) {
      values.timestamp = String(now());
      if (provider !== 'pionex') values.recvWindow = '5000';
    }
    // All request values are strict ASCII integers or validated alphanumeric symbols.
    const query = Object.keys(values).sort().map((key) => `${key}=${values[key]}`).join('&');
    let signedQuery = query;
    if (authenticated) {
      const signature = createHmac('sha256', input.credentials.secret)
        .update(provider === 'pionex' ? `GET${path}?${query}` : query).digest('hex');
      if (provider === 'pionex') headers['PIONEX-SIGNATURE'] = signature;
      else signedQuery += `&signature=${signature}`;
    }
    const url = `${config.origin}${path}${signedQuery ? `?${signedQuery}` : ''}`;
    // Signed URLs must bypass Next fetch tracing; public metadata retains its 8 MiB budget.
    const fetcher = dependencies.fetch ?? (authenticated ? fetchSourceHttps : globalThis.fetch);
    const response = await bounded(fetcher(url, { method: 'GET', headers, cache: 'no-store', redirect: 'error', signal }), signal);
    if (response.redirected || (response.url && (new URL(response.url).origin !== config.origin || new URL(response.url).pathname !== path))) throw new DirectSpotHistoryReadError('transport');
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 429 || response.status === 418) throw new DirectSpotHistoryReadError('rate-limit', retryAt(response, now()));
      if (response.status === 401 || response.status === 403) throw new DirectSpotHistoryReadError('auth');
      throw new DirectSpotHistoryReadError('transport');
    }
    return responseJson(response, markets ? 8 * 1024 * 1024 : DIRECT_SPOT_HISTORY_MAX_RESULT_BYTES, signal);
  }
  try {
    // Confirm BASE/QUOTE from exchange metadata, never by splitting an ambiguous concatenated symbol.
    const marketParams: Record<string, string> = provider === 'ourbit' ? { symbol: nativeSymbol }
      : provider === 'pionex' ? { symbols: nativeSymbol, type: 'SPOT' } : {};
    const markets = responseRows(provider, await get(config.markets, marketParams, false, true), true);
    const matches = markets.filter((row) => isObject(row) && row.symbol === nativeSymbol &&
      row[provider === 'pionex' ? 'baseCurrency' : 'baseAsset'] === base &&
      row[provider === 'pionex' ? 'quoteCurrency' : 'quoteAsset'] === quote &&
      (provider !== 'pionex' || row.type === 'SPOT'));
    if (matches.length !== 1) throw new DirectSpotHistoryReadError('market');
    const params: Record<string, string> = { symbol: nativeSymbol, startTime: String(range.startTime), endTime: String(range.endTime) };
    if (provider !== 'pionex') params.limit = String(DIRECT_SPOT_HISTORY_MAX_RECORDS);
    const rows = responseRows(provider, await get(config.history, params, true), false);
    const records: DirectSpotHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    for (const [position, row] of rows.entries()) {
      if (!isObject(row) || row.symbol !== nativeSymbol) throw new DirectSpotHistoryReadError('response');
      const record = sourceRow(row, provider, input, position);
      if (record.timestamp < range.startTime || record.timestamp > range.endTime) recordsOutsideRange++;
      else records.push(record);
    }
    const { credentials: _credentials, readOnlyConfirmation: _confirmation, ownerId, ...scope } = input;
    const result = directSpotHistoryResultSchema.parse({
      schemaVersion: 1, ownerId, exchangeSlug: provider, adapterId: `direct:${provider}`, adapterVersion: DIRECT_SPOT_HISTORY_VERSION,
      credentialFingerprint: createHash('sha256').update(JSON.stringify([ownerId, provider, input.credentials.apiKey])).digest('hex'),
      scope, requestedRange: range, requestedAt: new Date(requestedAt).toISOString(), fetchedAt: new Date(now()).toISOString(),
      status: 'single-page', coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only',
      economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers',
      recordsReceived: rows.length, recordsOutsideRange, records,
    });
    if (Buffer.byteLength(JSON.stringify(result)) > DIRECT_SPOT_HISTORY_MAX_RESULT_BYTES) throw new DirectSpotHistoryReadError('response');
    return result;
  } catch (error) {
    if (error instanceof DirectSpotHistoryReadError) throw error;
    if (signal.aborted) throw new DirectSpotHistoryReadError('timeout');
    if (error instanceof HttpsSourceTransportError) throw new DirectSpotHistoryReadError(error.code === 'timeout' ? 'timeout' : error.code === 'size' ? 'response' : 'transport');
    // Network errors may echo the signed URL or credentials. Never forward causes/messages.
    throw new DirectSpotHistoryReadError('response');
  }
}

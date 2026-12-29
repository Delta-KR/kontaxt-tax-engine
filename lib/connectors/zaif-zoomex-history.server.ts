import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import {
  ZAIF_ZOOMEX_HISTORY_MAX_BYTES, ZAIF_ZOOMEX_HISTORY_MAX_RECORDS, ZAIF_ZOOMEX_HISTORY_VERSION,
  zaifZoomexHistoryRequestSchema, zaifZoomexHistoryRecordSchema, zaifZoomexHistoryResultSchema, zaifZoomexHistoryTimeRange,
  type ZaifZoomexHistoryProvider, type ZaifZoomexHistoryRecord, type ZaifZoomexHistoryRequest, type ZaifZoomexHistoryResult,
} from './zaif-zoomex-history';

// Official contracts inspected 2026-09-09. Only fixed public-market and personal
// history requests are reachable; no CCXT/Bybit endpoint or semantic inference.
// Zaif: https://zaif-api-document.readthedocs.io/ja/latest/TradingAPI.html
// IDs: https://zaif-api-document.readthedocs.io/ja/latest/Q%26A.html
// Markets: https://zaif-api-document.readthedocs.io/ja/latest/PublicAPI.html
// Zoomex: https://zoomexglobal.github.io/docs/zh-TW/v3/order/execution
// Auth: https://zoomexglobal.github.io/docs/v3/intro
// Markets: https://zoomexglobal.github.io/docs/v3/market/instrument
const ORIGINS = { zaif: 'https://api.zaif.jp', zoomex: 'https://openapi.zoomex.com' } as const;
type Failure = 'input' | 'range' | 'market' | 'timeout' | 'rate-limit' | 'auth' | 'response' | 'transport';
const errorMessages: Record<Failure, string> = {
  input: '거래소·현물 거래쌍과 조회 전용 API 키를 다시 확인해 주세요.',
  range: '조회 기간은 지난 날짜로 지정해 주세요. 한국 시간 기준으로 Zaif는 최대 31일, Zoomex는 최대 7일을 조회해요.',
  market: '거래소에서 해당 현물 거래쌍을 확인하지 못했어요. 자산과 결제 통화 표기를 확인해 주세요.',
  timeout: '거래소 응답 시간이 길어 조회를 멈췄어요. 잠시 후 다시 시도해 주세요.',
  'rate-limit': '거래소 조회 한도에 도달했어요. 잠시 후 다시 시도해 주세요.',
  auth: '거래소 인증에 실패했어요. API 키·조회 권한·허용 IP와 다른 서비스에서 같은 키를 쓰는지 확인해 주세요.',
  response: '거래소 응답 형식이나 크기를 확인하지 못했어요. 원본 파일로 내역을 준비하거나 잠시 후 다시 시도해 주세요.',
  transport: '거래소와 연결하지 못했어요. 잠시 후 다시 시도해 주세요.',
};
export class ZaifZoomexHistoryReadError extends Error {
  constructor(readonly code: Failure, readonly retryAt?: number) {
    super(errorMessages[code]); this.name = 'ZaifZoomexHistoryReadError';
  }
}
export interface ZaifZoomexHistoryDependencies {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget?: (provider: string) => Promise<{ ok: boolean; reset?: number }>;
}
// Process-local, no credential/account storage. Zaif nonce supports fractional
// increments. A key shared with another client can still fail its nonce check.
let lastZaifNonceMillis = 0;
class ExactNumber { constructor(readonly source: string) {} }
type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof ExactNumber);

/** JSON.parse silently overwrites duplicate map keys, including Zaif fill IDs.
 * Check key uniqueness before parsing; JSON.parse then validates full grammar. */
function assertUniqueJsonKeys(text: string) {
  const stack: { object: boolean; key: boolean; names: Set<string> }[] = [];
  let tokens = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (/\s/.test(char)) continue;
    if (++tokens > 200_000) throw new ZaifZoomexHistoryReadError('response');
    if (char === '"') {
      const start = i++;
      for (; i < text.length; i++) {
        if (text[i] === '\\') { i++; continue; }
        if (text[i] === '"') break;
      }
      const top = stack.at(-1);
      if (top?.object && top.key) {
        const key: unknown = JSON.parse(text.slice(start, i + 1));
        if (typeof key !== 'string' || key.length > 256 || top.names.has(key)) throw new ZaifZoomexHistoryReadError('response');
        top.names.add(key); top.key = false;
      }
    } else if (char === '{' || char === '[') {
      if (stack.length >= 32) throw new ZaifZoomexHistoryReadError('response');
      stack.push({ object: char === '{', key: char === '{', names: new Set() });
    } else if (char === '}' || char === ']') stack.pop();
    else if (char === ',') { const top = stack.at(-1); if (top?.object) top.key = true; }
    else if (char !== ':') { while (i + 1 < text.length && !/[\s,}\]]/.test(text[i + 1])) i++; }
  }
}
function exactJson(text: string): unknown {
  let tokens = 0;
  try {
    assertUniqueJsonKeys(text);
    return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
      if (++tokens > 200_000 || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new ZaifZoomexHistoryReadError('response');
      if (typeof value !== 'number') return value;
      if (!context?.source || context.source.length > 256) throw new ZaifZoomexHistoryReadError('response');
      return new ExactNumber(context.source);
    });
  } catch { throw new ZaifZoomexHistoryReadError('response'); }
}
function textValue(value: unknown): string {
  const text = value instanceof ExactNumber ? value.source : value;
  if (typeof text !== 'string' || !text.length || text.length > 256 || /[\u0000-\u001f\u007f]/.test(text)) throw new ZaifZoomexHistoryReadError('response');
  return text;
}
function integer(value: unknown): number {
  const text = textValue(value);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new ZaifZoomexHistoryReadError('response');
  return Number(text);
}
function decimal(value: unknown): string {
  const text = textValue(value);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/.test(text)) throw new ZaifZoomexHistoryReadError('response');
  return text;
}
function optionalDecimal(value: unknown) { return value == null || value === '' ? null : decimal(value); }
function zaifTimestamp(value: unknown): number {
  const text = textValue(value);
  // Exact seconds-to-ms conversion, without rounding a fractional Number. More
  // precise source timestamps cannot fit the current millisecond row contract.
  if (!/^\d+(?:\.\d{1,3})?$/.test(text)) throw new ZaifZoomexHistoryReadError('response');
  const [seconds, fraction = ''] = text.split('.');
  const millis = BigInt(seconds) * 1000n + BigInt(fraction.padEnd(3, '0'));
  if (millis > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZaifZoomexHistoryReadError('response');
  return Number(millis);
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ZaifZoomexHistoryReadError('timeout'));
    if (signal.aborted) { void promise.catch(() => undefined); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then((v) => { signal.removeEventListener('abort', abort); resolve(v); },
      (e) => { signal.removeEventListener('abort', abort); reject(e); });
  });
}
async function responseJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get('content-length');
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if ((length && (!/^\d+$/.test(length) || Number(length) > ZAIF_ZOOMEX_HISTORY_MAX_BYTES)) ||
      (mime && mime !== 'application/json' && !mime.endsWith('+json')) || !response.body) {
    void response.body?.cancel().catch(() => undefined); throw new ZaifZoomexHistoryReadError('response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  try {
    while (true) {
      const part = await bounded(reader.read(), signal);
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > ZAIF_ZOOMEX_HISTORY_MAX_BYTES) throw new ZaifZoomexHistoryReadError('response');
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode(); return exactJson(text);
  } finally { void reader.cancel().catch(() => undefined); }
}
function zoomexResult(value: unknown): JsonObject {
  if (!isObject(value)) throw new ZaifZoomexHistoryReadError('response');
  const code = integer(value.retCode);
  if ([10003, 10004, 10005, 10010].includes(code)) throw new ZaifZoomexHistoryReadError('auth');
  if (code === 10006) throw new ZaifZoomexHistoryReadError('rate-limit');
  if (code !== 0 || !isObject(value.result) || value.result.category !== 'spot') throw new ZaifZoomexHistoryReadError('response');
  return value.result;
}
const SOURCE_KEYS = {
  zaif: ['currency_pair', 'action', 'amount', 'price', 'fee', 'fee_amount', 'your_action', 'bonus', 'timestamp'],
  zoomex: ['symbol', 'orderId', 'side', 'orderPrice', 'orderQty', 'leavesQty', 'orderType', 'stopOrderType', 'execFee', 'execId', 'execPrice', 'execQty', 'execType', 'execValue', 'execTime', 'isMaker', 'feeRate', 'markPrice', 'closedSize', 'seq'],
} as const;
function sourceRow(row: JsonObject, mapId: string | null, input: ZaifZoomexHistoryRequest, position: number): ZaifZoomexHistoryRecord {
  const original: JsonObject = Object.create(null);
  const jsonNumberPaths: string[] = [];
  for (const key of SOURCE_KEYS[input.exchangeSlug]) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    if (value !== null && typeof value === 'object' && !(value instanceof ExactNumber)) throw new ZaifZoomexHistoryReadError('response');
    const text = value instanceof ExactNumber ? value.source : value;
    if (typeof text === 'string' && (text.length > 256 || /[\u0000-\u001f\u007f]/.test(text) ||
        Object.values(input.credentials).some((credential) => text.includes(credential)))) throw new ZaifZoomexHistoryReadError('response');
    original[key] = text;
    if (value instanceof ExactNumber) jsonNumberPaths.push(`${mapId === null ? '' : '/' + mapId}/${key}`);
  }
  const fee = (key: ZaifZoomexHistoryRecord['fees'][number]['sourceField']) => ({
    sourceField: key, currency: null, cost: optionalDecimal(row[key]), semantics: 'component-unverified' as const,
  });
  if (input.exchangeSlug === 'zaif') {
    if (mapId === null || !/^\d{1,256}$/.test(mapId) || row.currency_pair !== input.symbol.toLowerCase().replace('/', '_') ||
        !['bid', 'ask', 'both'].includes(String(row.your_action))) throw new ZaifZoomexHistoryReadError('response');
    return {
      row: position, id: mapId, orderId: null, timestamp: zaifTimestamp(row.timestamp), symbol: input.symbol,
      side: row.your_action === 'bid' ? 'buy' : row.your_action === 'ask' ? 'sell' : 'self-trade',
      price: decimal(row.price), amount: decimal(row.amount), cost: null,
      fees: [fee('fee'), ...(['fee_amount', 'bonus'] as const).filter((key) => Object.hasOwn(row, key)).map(fee)],
      feeStatus: 'source-components-not-totalled', normalization: 'source-fields-unverified', rawStatus: 'source-row',
      // The map key is a native execution ID (official Q&A), not an order ID.
      rawJson: JSON.stringify({ [mapId]: original }), jsonNumberPaths,
    };
  }
  if (row.symbol !== input.symbol.replace('/', '') || !['Buy', 'Sell'].includes(String(row.side)) ||
      (row.execType !== undefined && row.execType !== '' && row.execType !== 'Trade')) throw new ZaifZoomexHistoryReadError('response');
  return {
    row: position, id: textValue(row.execId), orderId: textValue(row.orderId), timestamp: integer(row.execTime), symbol: input.symbol,
    side: row.side === 'Buy' ? 'buy' : 'sell', price: decimal(row.execPrice), amount: optionalDecimal(row.execQty), cost: optionalDecimal(row.execValue),
    fees: [fee('execFee')], feeStatus: 'source-components-not-totalled', normalization: 'source-fields-unverified', rawStatus: 'source-row',
    rawJson: JSON.stringify(original), jsonNumberPaths,
  };
}

/** Bounded source evidence only. No complete-history, ledger or tax import claim. */
export async function readZaifZoomexHistoryRaw(raw: unknown, dependencies: ZaifZoomexHistoryDependencies = {}): Promise<ZaifZoomexHistoryResult> {
  const checked = zaifZoomexHistoryRequestSchema.safeParse(raw);
  if (!checked.success) throw new ZaifZoomexHistoryReadError('input');
  const input = checked.data, provider = input.exchangeSlug;
  const now = dependencies.now ?? Date.now;
  const startNow = now();
  const range = zaifZoomexHistoryTimeRange(input, startNow);
  if (!range) throw new ZaifZoomexHistoryReadError('range');
  const cancellation = new AbortController();
  const operation = AbortSignal.any([cancellation.signal, AbortSignal.timeout(25_000), ...(dependencies.signal ? [dependencies.signal] : [])]);
  let requests = 0;
  async function request(path: string, query: URLSearchParams, signed: boolean): Promise<unknown> {
    if (++requests > 2) throw new ZaifZoomexHistoryReadError('response');
    if (operation.aborted) throw new ZaifZoomexHistoryReadError('timeout');
    const budget = dependencies.requestBudget ? await bounded(dependencies.requestBudget(provider), operation) : { ok: true };
    if (!budget.ok) throw new ZaifZoomexHistoryReadError('rate-limit', budget.reset);
    const headers: Record<string, string> = { Accept: 'application/json' };
    let method: 'GET' | 'POST' = 'GET', body: string | undefined;
    if (signed && provider === 'zaif') {
      method = 'POST';
      lastZaifNonceMillis = Math.max(now(), lastZaifNonceMillis + 1);
      if (!Number.isSafeInteger(lastZaifNonceMillis)) throw new ZaifZoomexHistoryReadError('input');
      const nonce = `${Math.floor(lastZaifNonceMillis / 1000)}.${String(lastZaifNonceMillis % 1000).padStart(3, '0')}`;
      query.set('nonce', nonce); body = query.toString();
      headers.key = input.credentials.apiKey;
      headers.sign = createHmac('sha512', input.credentials.secret).update(body).digest('hex');
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (signed) {
      const timestamp = String(now());
      headers['X-BAPI-API-KEY'] = input.credentials.apiKey;
      headers['X-BAPI-TIMESTAMP'] = timestamp; headers['X-BAPI-RECV-WINDOW'] = '5000'; headers['X-BAPI-SIGN-TYPE'] = '2';
      headers['X-BAPI-SIGN'] = createHmac('sha256', input.credentials.secret).update(timestamp + input.credentials.apiKey + '5000' + query.toString()).digest('hex');
    }
    const suffix = method === 'GET' && query.size ? '?' + query.toString() : '';
    const signal = AbortSignal.any([operation, AbortSignal.timeout(8_000)]);
    let response: Response;
    try {
      response = await bounded((dependencies.fetch ?? globalThis.fetch)(ORIGINS[provider] + path + suffix,
        { method, headers, body, signal, redirect: 'error', cache: 'no-store' }), signal);
    } catch (error) {
      if (error instanceof ZaifZoomexHistoryReadError) throw error;
      throw new ZaifZoomexHistoryReadError(signal.aborted ? 'timeout' : 'transport');
    }
    if (response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 429 || response.status === 418) {
        const retry = response.headers.get('retry-after');
        throw new ZaifZoomexHistoryReadError('rate-limit', retry && /^\d{1,6}$/.test(retry) ? now() + Math.min(Number(retry), 86_400) * 1000 : undefined);
      }
      throw new ZaifZoomexHistoryReadError([401, 403].includes(response.status) ? 'auth' : 'transport');
    }
    return responseJson(response, signal);
  }
  try {
    const [base, quote] = input.symbol.split('/');
    let rows: { mapId: string | null; value: unknown }[];
    if (provider === 'zaif') {
      const pair = input.symbol.toLowerCase().replace('/', '_');
      const market = await request(`/api/1/currency_pairs/${pair}`, new URLSearchParams(), false);
      if (!Array.isArray(market) || market.length > 100 || market.filter((m) => isObject(m) && m.currency_pair === pair &&
          typeof m.name === 'string' && m.name.toUpperCase() === input.symbol).length !== 1) throw new ZaifZoomexHistoryReadError('market');
      const result = await request('/tapi', new URLSearchParams({ method: 'trade_history', currency_pair: pair,
        // Ask through the next second and locally exclude it, so an execution
        // with fractional seconds in the final second is not lost to flooring.
        since: String(Math.floor(range.startTime / 1000)), end: String((range.endTime + 1) / 1000), count: '100', order: 'ASC' }), true);
      if (!isObject(result)) throw new ZaifZoomexHistoryReadError('response');
      if (integer(result.success) === 0) throw new ZaifZoomexHistoryReadError('auth');
      if (integer(result.success) !== 1 || !isObject(result.return)) throw new ZaifZoomexHistoryReadError('response');
      rows = Object.entries(result.return).map(([mapId, value]) => ({ mapId, value }));
    } else {
      const pair = base + quote;
      const market = zoomexResult(await request('/cloud/trade/v3/market/instruments-info', new URLSearchParams({ category: 'spot', symbol: pair }), false));
      if (!Array.isArray(market.list) || market.list.length > 100 || market.list.filter((m) => isObject(m) && m.symbol === pair &&
          m.baseCoin === base && m.quoteCoin === quote && (m.contractType === undefined || m.contractType === '')).length !== 1) throw new ZaifZoomexHistoryReadError('market');
      const result = zoomexResult(await request('/cloud/trade/v3/execution/list', new URLSearchParams({ category: 'spot', symbol: pair,
        startTime: String(range.startTime), endTime: String(range.endTime), limit: '100' }), true));
      if (!Array.isArray(result.list)) throw new ZaifZoomexHistoryReadError('response');
      // No cursor request: nonempty nextPageCursor never implies full coverage.
      if (result.nextPageCursor != null && (typeof result.nextPageCursor !== 'string' || result.nextPageCursor.length > 1024)) throw new ZaifZoomexHistoryReadError('response');
      rows = result.list.map((value) => ({ mapId: null, value }));
    }
    if (rows.length > ZAIF_ZOOMEX_HISTORY_MAX_RECORDS) throw new ZaifZoomexHistoryReadError('response');
    const ids = new Set<string>(), records: ZaifZoomexHistoryRecord[] = [];
    let recordsOutsideRange = 0;
    for (const [position, entry] of rows.entries()) {
      if (!isObject(entry.value)) throw new ZaifZoomexHistoryReadError('response');
      const row = zaifZoomexHistoryRecordSchema.parse(sourceRow(entry.value, entry.mapId, input, position));
      if (ids.has(row.id)) throw new ZaifZoomexHistoryReadError('response');
      ids.add(row.id);
      if (row.timestamp < range.startTime || row.timestamp > range.endTime) recordsOutsideRange++;
      else records.push(row);
    }
    const result = zaifZoomexHistoryResultSchema.parse({
      schemaVersion: 1, ownerId: input.ownerId, exchangeSlug: provider, adapterId: `direct:${provider}`, adapterVersion: ZAIF_ZOOMEX_HISTORY_VERSION,
      credentialFingerprint: createHash('sha256').update(JSON.stringify([input.ownerId, provider, input.credentials.apiKey])).digest('hex'),
      scope: { exchangeSlug: provider, symbol: input.symbol, startDate: input.startDate, endDate: input.endDate }, requestedRange: range,
      requestedAt: new Date(startNow).toISOString(), fetchedAt: new Date(now()).toISOString(),
      status: 'single-page', coverage: 'unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only',
      economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers',
      recordsReceived: rows.length, recordsOutsideRange, records,
    });
    const serialized = JSON.stringify(result);
    if (new TextEncoder().encode(serialized).byteLength > ZAIF_ZOOMEX_HISTORY_MAX_BYTES ||
        Object.values(input.credentials).some((credential) => serialized.includes(credential))) throw new ZaifZoomexHistoryReadError('response');
    return result;
  } catch (error) {
    if (error instanceof ZaifZoomexHistoryReadError) throw error;
    throw new ZaifZoomexHistoryReadError(operation.aborted ? 'timeout' : 'response');
  } finally {
    cancellation.abort(); input.credentials.apiKey = ''; input.credentials.secret = '';
  }
}

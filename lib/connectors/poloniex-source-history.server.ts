import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { checkRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import { assertUniqueJsonKeys } from './json-unique-keys';
import {
  POLONIEX_SOURCE_VERSION, POLONIEX_SOURCE_PROVIDER as PROVIDER, POLONIEX_SOURCE_LIMITS as LIMITS, POLONIEX_SOURCE_ID, POLONIEX_SENSITIVE_FIELD, POLONIEX_SOURCE_FIELDS,
  poloniexSourceHistoryRequestSchema, poloniexSourceHistoryTimeRange, poloniexSourceDecimal, poloniexSourceTimestamp,
  poloniexSourceKnownFieldsValid, poloniexSourceHistoryResultSchema, type PoloniexSourceHistoryResult,
} from './poloniex-source-history';

const errors = {
  input: 'Poloniex 거래쌍·최근 180일 안의 완료된 한국 시간 날짜 1~31일·HMAC API 키 입력값을 확인해 주세요.',
  owner: '로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.',
  credentials: 'Poloniex API 키의 입력값과 만료 여부를 확인해 주세요.',
  invalid: 'Poloniex 체결 원문의 식별자·시장·필드 형식을 확인하지 못했어요. 이번 응답은 반영하지 않았어요.',
  unavailable: 'Poloniex 체결 원자료를 받지 못했어요. 잠시 뒤 다시 조회해 주세요.',
  rate: 'Poloniex 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.',
  size: 'Poloniex 응답이 이번 조회 크기나 체결 100건 한도를 넘었어요.',
  timeout: 'Poloniex 체결 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.',
  aborted: 'Poloniex 체결 조회를 중단했어요.',
} as const;
export class PoloniexSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof errors) { super(errors[code]); this.name = 'PoloniexSourceHistoryReadError'; }
}
export interface PoloniexSourceHistoryDependencies {
  authenticatedOwnerId: string;
  /** Synthetic HTTP seam only. Production bypasses Next's instrumented fetch. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget?: (exchange: 'poloniex') => Promise<{ ok: boolean }>;
}
const fail = (code: keyof typeof errors): never => { throw new PoloniexSourceHistoryReadError(code); };
// Percent escape hex is case-insensitive; Base64 payload characters are not.
// Compare equivalent escapes and partially encoded ASCII without folding payload case.
function containsSecret(text: string, secrets: readonly string[]): boolean {
  const percentCase = (value: string) => value.replace(/%[0-9a-f]{2}/gi, escape => escape.toUpperCase());
  const normalized = percentCase(text);
  const decoded = percentCase(text.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16))));
  return secrets.some(secret => secret && (normalized.includes(percentCase(secret)) || decoded.includes(percentCase(secret)) ||
    (/^[a-f0-9]{64}$/i.test(secret) && text.toLowerCase().includes(secret.toLowerCase()))));
}
class SourceNumber { constructor(readonly text: string) {} }
function exactJson(body: string): unknown {
  try {
    assertUniqueJsonKeys(body, 16);
    let nodes = 0;
    return JSON.parse(body, (key: string, value: unknown, context?: { source?: string }) => {
      if (++nodes > 150_000 || ['__proto__', 'constructor', 'prototype'].includes(key)) return fail('invalid');
      if (typeof value !== 'number') return value;
      if (!context?.source || context.source.length > 256) return fail('invalid');
      return new SourceNumber(context.source);
    });
  } catch { return fail('invalid'); }
}
function sourceRow(value: unknown, secrets: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof SourceNumber) return fail('invalid');
  let nodes = 0;
  const jsonNumberPaths: string[] = [];
  const walk = (item: unknown, path: string, depth: number): unknown => {
    if (++nodes > 4096 || depth > 12) return fail('size');
    if (item instanceof SourceNumber) {
      if (containsSecret(item.text, secrets)) return fail('invalid');
      jsonNumberPaths.push(path); return item.text;
    }
    if (typeof item === 'string') {
      if (item.length > 16_384) return fail('size');
      if (containsSecret(item, secrets)) return fail('invalid');
      return item;
    }
    if (item === null || typeof item === 'boolean') return item;
    if (Array.isArray(item)) return item.map((child, index) => walk(child, `${path}/${index}`, depth + 1));
    if (item && typeof item === 'object') {
      const output: Record<string, unknown> = Object.create(null);
      for (const [key, child] of Object.entries(item)) {
        if (key.length > 128 || POLONIEX_SENSITIVE_FIELD.test(key) || containsSecret(key, secrets) || ['__proto__', 'constructor', 'prototype'].includes(key)) return fail('invalid');
        output[key] = walk(child, `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1);
      }
      return output;
    }
    return fail('invalid');
  };
  const raw = walk(value, '', 0) as Record<string, unknown>, rawJson = JSON.stringify(raw);
  if (Buffer.byteLength(rawJson, 'utf8') > 65_536 || jsonNumberPaths.length > 2048) return fail('size');
  return { raw, rawJson, jsonNumberPaths };
}

/** Native full page with exact numbers. No cost/fee asset or product-class inference. */
export async function readPoloniexSourceHistory(rawRequest: unknown, deps: PoloniexSourceHistoryDependencies): Promise<PoloniexSourceHistoryResult> {
  const parsed = poloniexSourceHistoryRequestSchema.safeParse(rawRequest);
  if (!parsed.success) return fail('input');
  const request = parsed.data, now = deps.now ?? Date.now;
  const inits: RequestInit[] = [], secretBytes = Buffer.from(request.credentials.secret, 'utf8');
  const secrets = [request.credentials.apiKey, request.credentials.secret, encodeURIComponent(request.credentials.apiKey), encodeURIComponent(request.credentials.secret)];
  try {
    if (!z.string().guid().safeParse(deps.authenticatedOwnerId).success || request.ownerId !== deps.authenticatedOwnerId) return fail('owner');
    const started = now();
    if (!Number.isSafeInteger(started) || started < 1_000_000_000_000 || started > 9_999_999_999_999) return fail('input');
    let range; try { range = poloniexSourceHistoryTimeRange(request, started); } catch { return fail('input'); }
    const controller = new AbortController();
    if (deps.signal?.aborted) return fail('aborted');
    const cancel = () => controller.abort(new PoloniexSourceHistoryReadError('aborted'));
    deps.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new PoloniexSourceHistoryReadError('timeout')), LIMITS.maxDurationMs);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(controller.signal.reason); controller.signal.addEventListener('abort', onAbort, { once: true }); });
    const active = () => {
      controller.signal.throwIfAborted();
      const time = now();
      if (!Number.isSafeInteger(time) || time < started || time - started >= LIMITS.maxDurationMs) return fail('timeout');
      return time;
    };
    let providerBytes = 0;
    try {
      const work = (async () => {
        const fetchPage = async (path: string, initial: RequestInit | ((sendTime: number) => RequestInit)) => {
          active();
          if (!(await (deps.requestBudget ? deps.requestBudget('poloniex') : checkRateLimit('exchange:poloniex', getExchangeRequestRateLimit()))).ok) return fail('rate');
          const sendTime = active();
          try { poloniexSourceHistoryTimeRange(request, sendTime); } catch { return fail('input'); }
          const url = `${PROVIDER.origin}${path}`, init = typeof initial === 'function' ? initial(sendTime) : initial;
          inits.push(init); Object.assign(init, { signal: controller.signal, cache: 'no-store', redirect: 'error' });
          const pending = (deps.fetch ?? fetchSourceHttps)(url, init);
          void pending.then(response => { if (controller.signal.aborted) void response.body?.cancel().catch(() => {}); }, () => {});
          const response = await pending;
          try { active(); } catch (error) { void response.body?.cancel().catch(() => {}); throw error; }
          if (response.status !== 200 || response.redirected || (response.url && response.url !== url)) {
            void response.body?.cancel().catch(() => {});
            return fail(response.status === 401 || response.status === 403 ? 'credentials' : response.status === 429 ? 'rate' : 'unavailable');
          }
          const declared = response.headers.get('content-length');
          if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > LIMITS.maxResponseBytes)) { void response.body?.cancel().catch(() => {}); return fail('size'); }
          const reader = response.body?.getReader(); if (!reader) return fail('invalid');
          const stop = () => { void reader.cancel().catch(() => {}); };
          controller.signal.addEventListener('abort', stop, { once: true });
          const chunks: Uint8Array[] = []; let size = 0;
          try {
            while (true) {
              const chunk = await reader.read(); active(); if (chunk.done) break;
              size += chunk.value.byteLength; if (size > LIMITS.maxResponseBytes) return fail('size');
              chunks.push(new Uint8Array(chunk.value));
            }
          } finally { controller.signal.removeEventListener('abort', stop); void reader.cancel().catch(() => {}); }
          providerBytes += size;
          let body; try { body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); } catch { return fail('invalid'); }
          const page = exactJson(body);
          if (!Array.isArray(page)) return fail('invalid');
          return page;
        };
        const [base, quote] = request.symbol.split('/'), nativeMarket = `${base}_${quote}`;
        const markets = await fetchPage(`${PROVIDER.marketsPath}/${encodeURIComponent(nativeMarket)}`, { method: 'GET', headers: { Accept: 'application/json' } });
        // This endpoint is for one exact symbol. Never silently discard an extra,
        // differently attributed or duplicate native market.
        if (markets.length !== 1) return fail('invalid');
        const selected = sourceRow(markets[0], secrets);
        if (['/symbol', '/baseCurrencyName', '/quoteCurrencyName'].some(path => selected.jsonNumberPaths.includes(path)) || selected.raw.symbol !== nativeMarket || selected.raw.baseCurrencyName !== base || selected.raw.quoteCurrencyName !== quote) return fail('invalid');
        const params = { symbols: nativeMarket, startTime: String(range.startTime), endTime: String(range.endTime), limit: '100' };
        const query = new URLSearchParams(params).toString();
        // Official Python SDK c2f7c623 request.py: sorted encodeURIComponent-
        // equivalent values including signTimestamp; HMAC-SHA256 then Base64.
        // https://api-docs.poloniex.com/spot/api/ (2026-09-29).
        const signedInit = (sendTime: number): RequestInit => {
          const signTimestamp = String(sendTime);
          const signing: Record<string, string> = { ...params, signTimestamp };
          const canonical = `GET\n${PROVIDER.historyPath}\n` + Object.keys(signing).sort().map(key => `${key}=${encodeURIComponent(signing[key])}`).join('&');
          const signature = createHmac('sha256', secretBytes).update(canonical, 'utf8').digest('base64');
          secrets.push(signature, encodeURIComponent(signature));
          return { method: 'GET', headers: { Accept: 'application/json', key: request.credentials.apiKey, signTimestamp, signature } };
        };
        const page = await fetchPage(`${PROVIDER.historyPath}?${query}`, signedInit);
        if (page.length > 100) return fail('size');
        const fingerprint = createHash('sha256').update(JSON.stringify([request.ownerId, 'poloniex', request.credentials.apiKey])).digest('hex');
        const records = page.map((value, row) => {
          const source = sourceRow(value, secrets), raw = source.raw;
          if (!poloniexSourceKnownFieldsValid(raw, source.jsonNumberPaths) || typeof raw.id !== 'string' || !POLONIEX_SOURCE_ID.test(raw.id) || raw.symbol !== nativeMarket) return fail('invalid');
          const timestamp = poloniexSourceTimestamp(raw.createTime);
          if (timestamp !== null && timestamp > active()) return fail('invalid');
          return { row, sourceId: `poloniex:${fingerprint}:${nativeMarket}:execution:${raw.id}`, sourcePointer: `/${row}`, sourceUnit: 'execution',
            tradeId: raw.id, orderId: raw.orderId ?? null, pageId: raw.pageId ?? null, symbol: request.symbol,
            sideRaw: raw.side ?? null, side: raw.side === 'BUY' ? 'buy' : raw.side === 'SELL' ? 'sell' : null,
            accountTypeRaw: raw.accountType ?? null, makerTakerRaw: raw.matchRole ?? null,
            sourceTimeRaw: raw.createTime ?? null, timestamp, amount: poloniexSourceDecimal(raw.quantity), quoteAmount: poloniexSourceDecimal(raw.amount),
            price: poloniexSourceDecimal(raw.price), fee: poloniexSourceDecimal(raw.feeAmount), feeCurrency: raw.feeCurrency ?? null,
            rawJson: source.rawJson, jsonNumberPaths: source.jsonNumberPaths,
            missingFields: POLONIEX_SOURCE_FIELDS.filter(field => !Object.hasOwn(raw, field)) };
        });
        const fetched = active();
        const result = { schemaVersion: 1, adapterVersion: POLONIEX_SOURCE_VERSION, adapterId: 'native:poloniex', ownerId: request.ownerId,
          exchangeSlug: 'poloniex', credentialFingerprint: fingerprint,
          scope: { exchangeSlug: 'poloniex', symbol: request.symbol, nativeMarket, base, quote, startDate: request.startDate, endDate: request.endDate,
            startTime: range.startTime, endTime: range.endTime, requestTimeUnit: 'epoch-milliseconds', limit: 100 },
          requestedAt: new Date(started).toISOString(), fetchedAt: new Date(fetched).toISOString(),
          market: { symbol: nativeMarket, base, quote, rawJson: selected.rawJson, jsonNumberPaths: selected.jsonNumberPaths },
          source: { endpoint: `${PROVIDER.origin}${PROVIDER.historyPath}`, method: 'GET', documentation: PROVIDER.documentation, accountOwnership: 'api-key-authenticated-not-independently-verified', signatureBasis: 'poloniex-hmac-sha256-base64' },
          status: 'single-page', sourceUnit: 'execution', coverage: 'incomplete', dateFilter: 'provider-requested-full-page', retention: 'rolling-180-days',
          timeBasis: 'native-create-time', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false,
          providerHasMore: null, pageLimitReached: records.length === 100, recordsReceived: records.length, recordsUnknownTime: records.filter(row => row.timestamp === null).length, recordsOutsideRange: records.filter(row => row.timestamp !== null && (row.timestamp < range.startTime || row.timestamp > range.endTime)).length, requestsMade: 2, providerBytes, durationMs: fetched - started,
          numberEncoding: 'source-number-text-with-json-pointers', records };
        const serialized = JSON.stringify(result);
        if (Buffer.byteLength(serialized, 'utf8') > LIMITS.maxResultBytes) return fail('size');
        if (containsSecret(serialized, secrets)) return fail('invalid');
        const checked = poloniexSourceHistoryResultSchema.safeParse(result); if (!checked.success) return fail('invalid');
        return checked.data;
      })();
      return await Promise.race([work, aborted]);
    } finally { controller.abort(); clearTimeout(timer); deps.signal?.removeEventListener('abort', cancel); if (onAbort) controller.signal.removeEventListener('abort', onAbort); }
  } catch (error) {
    if (error instanceof PoloniexSourceHistoryReadError) throw error;
    if (error instanceof HttpsSourceTransportError && (error.code === 'size' || error.code === 'timeout')) return fail(error.code);
    return fail('unavailable');
  } finally {
    secretBytes.fill(0); request.credentials.apiKey = ''; request.credentials.secret = ''; secrets.fill('');
    for (const init of inits) { if (init.headers && typeof init.headers === 'object') for (const key of Object.keys(init.headers)) delete (init.headers as Record<string, string>)[key]; init.body = undefined; }
  }
}

import 'server-only';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { checkRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import { assertUniqueJsonKeys } from './json-unique-keys';
import {
  LBANK_SOURCE_VERSION, LBANK_SOURCE_PROVIDER as PROVIDER, LBANK_SOURCE_LIMITS as LIMITS, LBANK_SOURCE_ID, LBANK_SENSITIVE_FIELD,
  lbankSourceHistoryRequestSchema, lbankSourceHistoryTimeRange, lbankSourceDecimal,
  lbankSourceKnownFieldsValid, lbankSourceHistoryResultSchema, type LbankSourceHistoryResult,
} from './lbank-source-history';

const errors = {
  input: 'LBank 거래쌍·완료된 한국 시간 날짜 1~2일·HmacSHA256 API 키 입력값을 확인해 주세요.',
  owner: '로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.',
  credentials: 'LBank API 키의 입력값과 만료 여부를 확인해 주세요.',
  invalid: 'LBank 체결 원문의 식별자·시장·필드 형식을 확인하지 못했어요. 이번 응답은 반영하지 않았어요.',
  unavailable: 'LBank 체결 원자료를 받지 못했어요. 잠시 뒤 다시 조회해 주세요.',
  rate: 'LBank 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.',
  size: 'LBank 응답이 이번 조회 크기나 체결 100건 한도를 넘었어요.',
  timeout: 'LBank 체결 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.',
  aborted: 'LBank 체결 조회를 중단했어요.',
} as const;
export class LbankSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof errors) { super(errors[code]); this.name = 'LbankSourceHistoryReadError'; }
}
export interface LbankSourceHistoryDependencies {
  authenticatedOwnerId: string;
  /** Synthetic HTTP seam only. Production bypasses Next's instrumented fetch. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  echostr?: () => string;
  signal?: AbortSignal;
  requestBudget?: (exchange: 'lbank') => Promise<{ ok: boolean }>;
}
const fail = (code: keyof typeof errors): never => { throw new LbankSourceHistoryReadError(code); };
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
  const containsSecret = (text: string) => secrets.some(secret => secret && (text.includes(secret) || (/^[a-f0-9]{64}$/i.test(secret) && text.toLowerCase().includes(secret.toLowerCase()))));
  const walk = (item: unknown, path: string, depth: number): unknown => {
    if (++nodes > 4096 || depth > 12) return fail('size');
    if (item instanceof SourceNumber) {
      if (containsSecret(item.text)) return fail('invalid');
      jsonNumberPaths.push(path); return item.text;
    }
    if (typeof item === 'string') {
      if (item.length > 16_384) return fail('size');
      if (containsSecret(item)) return fail('invalid');
      return item;
    }
    if (item === null || typeof item === 'boolean') return item;
    if (Array.isArray(item)) return item.map((child, index) => walk(child, `${path}/${index}`, depth + 1));
    if (item && typeof item === 'object') {
      const output: Record<string, unknown> = Object.create(null);
      for (const [key, child] of Object.entries(item)) {
        if (key.length > 128 || LBANK_SENSITIVE_FIELD.test(key) || containsSecret(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) return fail('invalid');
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

/** Native full page with exact numbers. No trade/update time, gross, fee asset, or product-class inference. */
export async function readLbankSourceHistory(rawRequest: unknown, deps: LbankSourceHistoryDependencies): Promise<LbankSourceHistoryResult> {
  const parsed = lbankSourceHistoryRequestSchema.safeParse(rawRequest);
  if (!parsed.success) return fail('input');
  const request = parsed.data, now = deps.now ?? Date.now;
  const inits: RequestInit[] = [], secretBytes = Buffer.from(request.credentials.secret, 'utf8');
  const secrets = [request.credentials.apiKey, request.credentials.secret];
  try {
    if (!z.string().guid().safeParse(deps.authenticatedOwnerId).success || request.ownerId !== deps.authenticatedOwnerId) return fail('owner');
    const started = now();
    if (!Number.isSafeInteger(started) || started < 1_000_000_000_000 || started > 9_999_999_999_999) return fail('input');
    let range; try { range = lbankSourceHistoryTimeRange(request, started); } catch { return fail('input'); }
    const controller = new AbortController();
    if (deps.signal?.aborted) return fail('aborted');
    const cancel = () => controller.abort(new LbankSourceHistoryReadError('aborted'));
    deps.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new LbankSourceHistoryReadError('timeout')), LIMITS.maxDurationMs);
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
          if (!(await (deps.requestBudget ? deps.requestBudget('lbank') : checkRateLimit('exchange:lbank', getExchangeRequestRateLimit()))).ok) return fail('rate');
          const sendTime = active();
          try { lbankSourceHistoryTimeRange(request, sendTime); } catch { return fail('input'); }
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
          const envelope = exactJson(body);
          if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope instanceof SourceNumber) return fail('invalid');
          const fields = envelope as Record<string, unknown>, code = fields.error_code instanceof SourceNumber ? fields.error_code.text : fields.error_code;
          if (code !== '0' || (fields.result !== true && fields.result !== 'true')) return fail('invalid');
          if (!Array.isArray(fields.data)) return fail('invalid');
          return fields.data;
        };
        const markets = await fetchPage(PROVIDER.marketsPath, { method: 'GET', headers: { Accept: 'application/json' } });
        if (markets.length > 20_000) return fail('size');
        const ids = new Set<string>(), matches: Record<string, unknown>[] = [], [base, quote] = request.symbol.split('/');
        const nativeMarket = `${base.toLowerCase()}_${quote.toLowerCase()}`;
        for (const value of markets) {
          if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof SourceNumber) return fail('invalid');
          const market = value as Record<string, unknown>, id = market.symbol;
          if (typeof id !== 'string' || !/^[a-z0-9]{1,30}_[a-z0-9]{1,30}$/.test(id) || ids.has(id)) return fail('invalid');
          ids.add(id);
          if (id === nativeMarket) matches.push(market);
        }
        if (matches.length !== 1) return fail('invalid');
        const selected = sourceRow(matches[0], secrets);
        // Official Node SDK 2d045eb APIBase.js/buildQueryString signs each value
        // with encodeURIComponent before MD5, then preencodes business params
        // before Axios 1.6.8 form serialization (but not api_key or sign).
        // https://github.com/LBank-exchange/lbank-connector-nodejs (2026-09-29).
        const signedInit = (sendTime: number): RequestInit => {
          const echostr = (deps.echostr ?? (() => randomBytes(20).toString('hex')))();
          if (!/^[A-Za-z0-9]{30,40}$/.test(echostr)) return fail('input');
          const timestamp = String(sendTime), signature_method = 'HmacSHA256';
          const params = { symbol: nativeMarket, startTime: range.startTime, endTime: range.endTime, limit: '100' };
          const signing: Record<string, string> = { ...params, api_key: request.credentials.apiKey, echostr, timestamp, signature_method };
          const canonical = Object.keys(signing).sort().map(key => `${key}=${encodeURIComponent(signing[key])}`).join('&');
          const prepared = createHash('md5').update(canonical, 'utf8').digest('hex').toUpperCase();
          const sign = createHmac('sha256', secretBytes).update(prepared, 'utf8').digest('hex');
          secrets.push(sign);
          return { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', timestamp, echostr, signature_method },
            body: new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([key, value]) => [key, encodeURIComponent(value)])), api_key: request.credentials.apiKey, sign }).toString() };
        };
        const page = await fetchPage(PROVIDER.historyPath, signedInit);
        if (page.length > 100) return fail('size');
        const fingerprint = createHash('sha256').update(JSON.stringify([request.ownerId, 'lbank', request.credentials.apiKey])).digest('hex');
        const fields = ['id', 'orderId', 'symbol', 'time', 'qty', 'quoteQty', 'price', 'commission', 'isBuyer', 'isMaker'];
        const records = page.map((value, row) => {
          const source = sourceRow(value, secrets), raw = source.raw;
          if (!lbankSourceKnownFieldsValid(raw) || typeof raw.id !== 'string' || !LBANK_SOURCE_ID.test(raw.id) || raw.symbol !== nativeMarket) return fail('invalid');
          return { row, sourceId: `lbank:${fingerprint}:${nativeMarket}:execution:${raw.id}`, sourcePointer: `/data/${row}`, sourceUnit: 'execution',
            tradeId: raw.id, orderId: raw.orderId ?? null, symbol: request.symbol,
            isBuyerRaw: raw.isBuyer ?? null, isMakerRaw: raw.isMaker ?? null, side: typeof raw.isBuyer === 'boolean' ? raw.isBuyer ? 'buy' : 'sell' : null,
            sourceTimeRaw: raw.time ?? null, timestamp: null, amount: lbankSourceDecimal(raw.qty), quoteAmount: lbankSourceDecimal(raw.quoteQty),
            price: lbankSourceDecimal(raw.price), fee: lbankSourceDecimal(raw.commission), feeCurrency: null, rawJson: source.rawJson, jsonNumberPaths: source.jsonNumberPaths,
            missingFields: fields.filter(field => !Object.hasOwn(raw, field)) };
        });
        const fetched = active();
        const result = { schemaVersion: 1, adapterVersion: LBANK_SOURCE_VERSION, adapterId: 'native:lbank', ownerId: request.ownerId,
          exchangeSlug: 'lbank', credentialFingerprint: fingerprint,
          scope: { exchangeSlug: 'lbank', symbol: request.symbol, nativeMarket, base, quote, startDate: request.startDate, endDate: request.endDate,
            startTime: range.startTime, endTime: range.endTime, requestTimezone: 'UTC+08:00', limit: 100 },
          requestedAt: new Date(started).toISOString(), fetchedAt: new Date(fetched).toISOString(),
          market: { symbol: nativeMarket, base, quote, rawJson: selected.rawJson, jsonNumberPaths: selected.jsonNumberPaths },
          source: { endpoint: `${PROVIDER.origin}${PROVIDER.historyPath}`, method: 'POST', documentation: PROVIDER.documentation, accountOwnership: 'api-key-authenticated-not-independently-verified', signatureBasis: 'lbank-v2-upper-md5-hmac-sha256' },
          status: 'single-page', sourceUnit: 'execution', coverage: 'incomplete', dateFilter: 'provider-requested-local-unverified', retention: 'not-established',
          timeBasis: 'native-time-semantics-unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false,
          providerHasMore: null, pageLimitReached: records.length === 100, recordsReceived: records.length, requestsMade: 2, providerBytes, durationMs: fetched - started,
          numberEncoding: 'source-number-text-with-json-pointers', records };
        const serialized = JSON.stringify(result);
        if (Buffer.byteLength(serialized, 'utf8') > LIMITS.maxResultBytes) return fail('size');
        if (secrets.some(secret => secret && (serialized.includes(secret) || (/^[a-f0-9]{64}$/i.test(secret) && serialized.toLowerCase().includes(secret.toLowerCase()))))) return fail('invalid');
        const checked = lbankSourceHistoryResultSchema.safeParse(result); if (!checked.success) return fail('invalid');
        return checked.data;
      })();
      return await Promise.race([work, aborted]);
    } finally { controller.abort(); clearTimeout(timer); deps.signal?.removeEventListener('abort', cancel); if (onAbort) controller.signal.removeEventListener('abort', onAbort); }
  } catch (error) {
    if (error instanceof LbankSourceHistoryReadError) throw error;
    if (error instanceof HttpsSourceTransportError && (error.code === 'size' || error.code === 'timeout')) return fail(error.code);
    return fail('unavailable');
  } finally {
    secretBytes.fill(0); request.credentials.apiKey = ''; request.credentials.secret = ''; secrets.fill('');
    for (const init of inits) { if (init.headers && typeof init.headers === 'object') for (const key of Object.keys(init.headers)) delete (init.headers as Record<string, string>)[key]; init.body = undefined; }
  }
}

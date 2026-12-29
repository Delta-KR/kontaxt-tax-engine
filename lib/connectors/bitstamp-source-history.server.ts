import 'server-only';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { checkRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { fetchSourceHttps, fetchBitstampSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import { assertUniqueJsonKeys } from './json-unique-keys';
import {
  BITSTAMP_SOURCE_VERSION, BITSTAMP_SOURCE_PROVIDER as PROVIDER, BITSTAMP_SOURCE_LIMITS as LIMITS, BITSTAMP_SOURCE_ID, BITSTAMP_SENSITIVE_FIELD,
  bitstampSourceHistoryRequestSchema, bitstampSourceHistoryTimeRange, bitstampSourceDateTime, bitstampSourceScalar, bitstampSourceDecimal,
  bitstampSourceKnownFieldsValid, bitstampSourceHistoryResultSchema, type BitstampSourceHistoryResult,
} from './bitstamp-source-history';

const errors = {
  input: 'Bitstamp 거래쌍·최근 30일 안의 완료된 날짜·API 키 입력값을 확인해 주세요.',
  owner: '로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.',
  credentials: 'Bitstamp API 키의 입력값과 만료 여부를 확인해 주세요.',
  invalid: 'Bitstamp 거래기록 원문의 식별자·시장·응답 서명을 확인하지 못했어요. 이번 응답은 반영하지 않았어요.',
  unavailable: 'Bitstamp 거래기록 원자료를 받지 못했어요. 잠시 뒤 다시 조회해 주세요.',
  rate: 'Bitstamp 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.',
  size: 'Bitstamp 응답이 이번 조회 크기나 거래기록 100건 한도를 넘었어요.',
  timeout: 'Bitstamp 거래기록 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.',
  aborted: 'Bitstamp 거래기록 조회를 중단했어요.',
} as const;
export class BitstampSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof errors) { super(errors[code]); this.name = 'BitstampSourceHistoryReadError'; }
}
export interface BitstampSourceHistoryDependencies {
  authenticatedOwnerId: string;
  /** Synthetic HTTP seam only. Production bypasses Next's instrumented fetch. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  nonce?: () => string;
  signal?: AbortSignal;
  requestBudget?: (exchange: 'bitstamp') => Promise<{ ok: boolean }>;
}
const fail = (code: keyof typeof errors): never => { throw new BitstampSourceHistoryReadError(code); };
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
        if (key.length > 128 || BITSTAMP_SENSITIVE_FIELD.test(key) || containsSecret(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) return fail('invalid');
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

/** Bounded native transaction page. No datetime timezone, transaction type, gross or fee-currency inference. */
export async function readBitstampSourceHistory(rawRequest: unknown, deps: BitstampSourceHistoryDependencies): Promise<BitstampSourceHistoryResult> {
  const parsed = bitstampSourceHistoryRequestSchema.safeParse(rawRequest);
  if (!parsed.success) return fail('input');
  const request = parsed.data, now = deps.now ?? Date.now;
  const inits: RequestInit[] = [], secretBytes = Buffer.from(request.credentials.secret, 'utf8');
  const secrets = [request.credentials.apiKey, request.credentials.secret];
  try {
    if (!z.string().guid().safeParse(deps.authenticatedOwnerId).success || request.ownerId !== deps.authenticatedOwnerId) return fail('owner');
    const started = now();
    if (!Number.isSafeInteger(started) || started < 1_000_000_000_000 || started > 9_999_999_999_999) return fail('input');
    let range; try { range = bitstampSourceHistoryTimeRange(request, started); } catch { return fail('input'); }
    const controller = new AbortController();
    if (deps.signal?.aborted) return fail('aborted');
    const cancel = () => controller.abort(new BitstampSourceHistoryReadError('aborted'));
    deps.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new BitstampSourceHistoryReadError('timeout')), LIMITS.maxDurationMs);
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
        const fetchPage = async (path: string, initial: RequestInit | ((sendTime: number) => RequestInit), verify?: (headers: readonly string[], bytes: Uint8Array) => void) => {
          active();
          if (!(await (deps.requestBudget ? deps.requestBudget('bitstamp') : checkRateLimit('exchange:bitstamp', getExchangeRequestRateLimit()))).ok) return fail('rate');
          const sendTime = active();
          if (verify) { try { bitstampSourceHistoryTimeRange(request, sendTime); } catch { return fail('input'); } }
          const url = `${PROVIDER.origin}${path}`, init = typeof initial === 'function' ? initial(sendTime) : initial;
          inits.push(init); Object.assign(init, { signal: controller.signal, cache: 'no-store', redirect: 'error' });
          let transportVerified = false;
          const verifyOnce = (headers: readonly string[], bytes: Uint8Array) => { active(); verify!(headers, bytes); transportVerified = true; };
          const pending = deps.fetch ? deps.fetch(url, init) : verify
            ? fetchBitstampSourceHttps(url, init, { verifyResponse: verifyOnce }) : fetchSourceHttps(url, init);
          void pending.then(response => { if (controller.signal.aborted) void response.body?.cancel().catch(() => {}); }, () => {});
          const response = await pending;
          try { active(); } catch (error) { void response.body?.cancel().catch(() => {}); throw error; }
          if (response.status !== 200 || response.redirected || (response.url && response.url !== url)) {
            void response.body?.cancel().catch(() => {});
            return fail(response.status === 401 || response.status === 403 ? 'credentials' : response.status === 429 ? 'rate' : 'unavailable');
          }
          if (verify && response.headers.get('content-encoding') && response.headers.get('content-encoding') !== 'identity') { void response.body?.cancel().catch(() => {}); return fail('invalid'); }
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
              chunks.push(chunk.value);
            }
          } finally { controller.signal.removeEventListener('abort', stop); void reader.cancel().catch(() => {}); }
          const bytes = Buffer.concat(chunks); providerBytes += size;
          if (verify) {
            if (deps.fetch) verifyOnce(Array.from(response.headers).flat(), bytes);
            else if (!transportVerified) return fail('invalid');
          }
          let body; try { body = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return fail('invalid'); }
          return exactJson(body);
        };
        const markets = await fetchPage(PROVIDER.marketsPath, { method: 'GET', headers: { Accept: 'application/json' } });
        if (!Array.isArray(markets) || markets.length > 20_000) return fail('invalid');
        const ids = new Set<string>(), matches: Record<string, unknown>[] = [], [base, quote] = request.symbol.split('/');
        for (const value of markets) {
          if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof SourceNumber) return fail('invalid');
          const market = value as Record<string, unknown>, id = market.market_symbol;
          if (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id) || ids.has(id)) return fail('invalid');
          ids.add(id);
          if (market.base_currency === base && market.counter_currency === quote && market.market_type === 'SPOT') matches.push(market);
        }
        if (matches.length !== 1) return fail('invalid');
        const selected = sourceRow(matches[0], secrets), nativeMarket = selected.raw.market_symbol as string;
        if (selected.raw.name !== undefined && selected.raw.name !== request.symbol) return fail('invalid');
        const path = `/api/v2/user_transactions/${nativeMarket}/`, contentType = 'application/x-www-form-urlencoded';
        const body = new URLSearchParams({ offset: '0', limit: '100', sort: 'desc', since_timestamp: String(range.sinceTimestamp), until_timestamp: String(range.untilTimestamp) }).toString();
        let nonce = '', timestamp = '';
        const signedInit = (sendTime: number): RequestInit => {
          nonce = (deps.nonce ?? randomUUID)(); timestamp = String(sendTime);
          if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(nonce)) return fail('input');
          const signature = createHmac('sha256', secretBytes).update(`BITSTAMP ${request.credentials.apiKey}POSTwww.bitstamp.net${path}${contentType}${nonce}${timestamp}v2${body}`, 'utf8').digest('hex');
          secrets.push(signature, signature.toUpperCase());
          const headers = { 'X-Auth': `BITSTAMP ${request.credentials.apiKey}`, 'X-Auth-Signature': signature, 'X-Auth-Nonce': nonce, 'X-Auth-Timestamp': timestamp, 'X-Auth-Version': 'v2', 'Content-Type': contentType, Accept: 'application/json', 'Accept-Encoding': 'identity' };
          return { method: 'POST', headers, body };
        };
        const verify = (rawHeaders: readonly string[], bytes: Uint8Array) => {
          if (rawHeaders.length % 2) return fail('invalid');
          const get = (name: string) => { const found: string[] = []; for (let i = 0; i < rawHeaders.length; i += 2) if (rawHeaders[i].toLowerCase() === name) found.push(rawHeaders[i + 1]); if (found.length !== 1) return fail('invalid'); return found[0]; };
          const responseType = get('content-type'), responseSignature = get('x-server-auth-signature');
          if (!/^application\/json(?:\s*;[^\r\n]*)?$/i.test(responseType) || !/^[a-f0-9]{64}$/i.test(responseSignature)) return fail('invalid');
          const expected = createHmac('sha256', secretBytes).update(nonce + timestamp + responseType, 'utf8').update(bytes).digest();
          if (!timingSafeEqual(expected, Buffer.from(responseSignature, 'hex'))) return fail('invalid');
          secrets.push(responseSignature, responseSignature.toLowerCase(), responseSignature.toUpperCase());
        };
        const page = await fetchPage(path, signedInit, verify);
        if (!Array.isArray(page)) return fail('invalid'); if (page.length > 100) return fail('size');
        const fingerprint = createHash('sha256').update(JSON.stringify([request.ownerId, 'bitstamp', request.credentials.apiKey])).digest('hex');
        const baseKey = base.toLowerCase(), quoteKey = quote.toLowerCase(), priceKey = `${baseKey}_${quoteKey}`;
        const fields = ['id', 'datetime', 'type', baseKey, quoteKey, priceKey, 'fee', 'self_trade'];
        const records = page.map((value, row) => {
          const source = sourceRow(value, secrets), raw = source.raw;
          if (!bitstampSourceKnownFieldsValid(raw, base, quote) || typeof raw.id !== 'string' || !BITSTAMP_SOURCE_ID.test(raw.id) || !bitstampSourceDateTime(raw.datetime) ||
              (raw.order_id !== undefined && raw.order_id !== null && (typeof raw.order_id !== 'string' || !BITSTAMP_SOURCE_ID.test(raw.order_id)))) return fail('invalid');
          return { row, sourceId: `bitstamp:${fingerprint}:${nativeMarket}:transaction:${raw.id}`, sourcePointer: `/${row}`, sourceUnit: 'transaction',
            transactionId: raw.id, orderId: raw.order_id ?? null, symbol: request.symbol, typeRaw: bitstampSourceScalar(raw.type), selfTradeRaw: typeof raw.self_trade === 'boolean' ? raw.self_trade : null,
            sourceTimeRaw: raw.datetime, timestamp: null, side: null, baseAmount: bitstampSourceDecimal(raw[baseKey]), quoteAmount: bitstampSourceDecimal(raw[quoteKey]),
            price: bitstampSourceDecimal(raw[priceKey]), fee: bitstampSourceDecimal(raw.fee), feeCurrency: null, rawJson: source.rawJson, jsonNumberPaths: source.jsonNumberPaths,
            missingFields: fields.filter(field => !Object.hasOwn(raw, field)) };
        });
        const fetched = active();
        const result = { schemaVersion: 1, adapterVersion: BITSTAMP_SOURCE_VERSION, adapterId: 'native:bitstamp', ownerId: request.ownerId,
          exchangeSlug: 'bitstamp', credentialFingerprint: fingerprint,
          scope: { exchangeSlug: 'bitstamp', symbol: request.symbol, nativeMarket, base, quote, startDate: request.startDate, endDate: request.endDate,
            sinceTimestamp: range.sinceTimestamp, untilTimestamp: range.untilTimestamp, offset: 0, limit: 100, sort: 'desc' },
          requestedAt: new Date(started).toISOString(), fetchedAt: new Date(fetched).toISOString(),
          market: { symbol: nativeMarket, base, quote, rawJson: selected.rawJson, jsonNumberPaths: selected.jsonNumberPaths },
          source: { endpoint: `${PROVIDER.origin}${path}`, method: 'POST', documentation: PROVIDER.documentation, accountOwnership: 'api-key-authenticated-not-independently-verified', signatureBasis: 'bitstamp-v2-hmac-sha256', responseAuthentication: 'hmac-sha256-verified' },
          status: 'single-page', sourceUnit: 'transaction', coverage: 'incomplete', dateFilter: 'provider-requested-local-unverified', retention: 'timestamp-filters-rolling-30-days',
          timeBasis: 'source-timezone-unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false,
          providerHasMore: null, pageLimitReached: records.length === 100, recordsReceived: records.length, requestsMade: 2, providerBytes, durationMs: fetched - started,
          numberEncoding: 'source-number-text-with-json-pointers', records };
        const serialized = JSON.stringify(result);
        if (Buffer.byteLength(serialized, 'utf8') > LIMITS.maxResultBytes) return fail('size');
        if (secrets.some(secret => secret && (serialized.includes(secret) || (/^[a-f0-9]{64}$/i.test(secret) && serialized.toLowerCase().includes(secret.toLowerCase()))))) return fail('invalid');
        const checked = bitstampSourceHistoryResultSchema.safeParse(result); if (!checked.success) return fail('invalid');
        return checked.data;
      })();
      return await Promise.race([work, aborted]);
    } finally { controller.abort(); clearTimeout(timer); deps.signal?.removeEventListener('abort', cancel); if (onAbort) controller.signal.removeEventListener('abort', onAbort); }
  } catch (error) {
    if (error instanceof BitstampSourceHistoryReadError) throw error;
    if (error instanceof HttpsSourceTransportError && (error.code === 'size' || error.code === 'timeout')) return fail(error.code);
    return fail('unavailable');
  } finally {
    secretBytes.fill(0); request.credentials.apiKey = ''; request.credentials.secret = ''; secrets.fill('');
    for (const init of inits) { if (init.headers && typeof init.headers === 'object') for (const key of Object.keys(init.headers)) delete (init.headers as Record<string, string>)[key]; init.body = undefined; }
  }
}

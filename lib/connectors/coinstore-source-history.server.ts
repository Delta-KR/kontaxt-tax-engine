import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { COINSTORE_SOURCE_ENDPOINT, COINSTORE_SOURCE_DOCS, COINSTORE_SOURCE_VERSION, COINSTORE_SOURCE_FIELDS, COINSTORE_SOURCE_LIMITS as LIMITS, coinstoreSourceHistoryRequestSchema, coinstoreSourceHistoryResultSchema, type CoinstoreSourceHistoryRecord, type CoinstoreSourceHistoryResult } from './coinstore-source-history';

const errors = {
  input: 'Coinstore 거래쌍 코드와 조회 전용 API 키를 확인해 주세요. 날짜나 다른 조회 조건은 입력하지 않아요.',
  owner: '로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.',
  credentials: 'Coinstore API 키의 읽기 권한·입력값·IP 허용 설정을 확인해 주세요.',
  invalid: 'Coinstore 원문 기록의 식별자나 조회 범위를 확인하지 못했어요. 이번 응답은 반영하지 않았어요.',
  unavailable: 'Coinstore 체결 원문을 받지 못했어요. 잠시 뒤 다시 조회해 주세요.',
  rate: 'Coinstore 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.',
  size: 'Coinstore 응답이 이번 조회 크기나 20건 한도를 넘었어요.',
  timeout: '30초 안에 Coinstore 조회를 끝내지 못했어요. 잠시 뒤 다시 조회해 주세요.',
  aborted: 'Coinstore 원문 조회를 중단했어요.',
} as const;
export class CoinstoreSourceHistoryReadError extends Error { constructor(readonly code: keyof typeof errors) { super(errors[code]); this.name = 'CoinstoreSourceHistoryReadError'; } }
export interface CoinstoreSourceHistoryDependencies { authenticatedOwnerId: string; fetch?: typeof fetch; now?: () => number; signal?: AbortSignal; requestBudget?: (exchange: 'coinstore') => Promise<{ ok: boolean }>; }
const fail = (code: keyof typeof errors): never => { throw new CoinstoreSourceHistoryReadError(code); };
class SourceNumber { constructor(readonly text: string) {} }
function exactJson(body: string): unknown {
  let count = 0;
  try { return JSON.parse(body, (key: string, value: unknown, context?: { source?: string }) => {
    if (++count > 25000 || ['__proto__', 'constructor', 'prototype'].includes(key)) return fail('invalid');
    if (typeof value !== 'number') return value;
    if (!context?.source || context.source.length > 256) return fail('invalid');
    return new SourceNumber(context.source);
  }); } catch { return fail('invalid'); }
}
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof SourceNumber) return fail('invalid'); return value as Record<string, unknown>; }
function scalar(value: unknown): string | null {
  if (value == null) return null; if (value instanceof SourceNumber) return value.text;
  if (typeof value !== 'string' || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return fail('invalid'); return value;
}

/** A single authenticated read. Numeric time and currency IDs remain source fields, without guessed normalization. */
export async function readCoinstoreSourceHistory(rawRequest: unknown, deps: CoinstoreSourceHistoryDependencies): Promise<CoinstoreSourceHistoryResult> {
  const parsed = coinstoreSourceHistoryRequestSchema.safeParse(rawRequest); if (!parsed.success) return fail('input');
  const request = parsed.data; let secretBytes: Buffer | undefined; let signingKey: Buffer | undefined;
  const headers: Record<string, string> = {}; let responseBody = '';
  try {
    if (!z.string().guid().safeParse(deps?.authenticatedOwnerId).success || request.ownerId !== deps.authenticatedOwnerId) return fail('owner');
    const now = deps.now ?? Date.now, started = now();
    if (!Number.isSafeInteger(started) || started < 1_000_000_000_000 || started > 9_999_999_999_999) return fail('input');
    const controller = new AbortController(); const cancel = () => controller.abort(new CoinstoreSourceHistoryReadError('aborted'));
    if (deps.signal?.aborted) return fail('aborted'); deps.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new CoinstoreSourceHistoryReadError('timeout')), LIMITS.maxDurationMs);
    let abortListener: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => { abortListener = () => reject(controller.signal.reason); controller.signal.addEventListener('abort', abortListener, { once: true }); });
    try {
      return await Promise.race([aborted, (async () => {
        const active = () => { controller.signal.throwIfAborted(); if (!Number.isSafeInteger(now()) || now() < started || now() - started >= LIMITS.maxDurationMs) return fail('timeout'); };
        if (deps.requestBudget && !(await deps.requestBudget('coinstore')).ok) return fail('rate'); active();
        const stamp = now(); const query = `symbol=${request.symbol}&pageNum=1&pageSize=20`; const url = `${COINSTORE_SOURCE_ENDPOINT}?${query}`;
        secretBytes = Buffer.from(request.credentials.secret, 'utf8');
        signingKey = Buffer.from(createHmac('sha256', secretBytes).update(String(Math.floor(stamp / 30000))).digest('hex'), 'utf8');
        Object.assign(headers, { 'X-CS-APIKEY': request.credentials.apiKey, 'X-CS-EXPIRES': String(stamp), 'X-CS-SIGN': createHmac('sha256', signingKey).update(query).digest('hex'), 'Content-Type': 'application/json', Accept: 'application/json' });
        const response = await (deps.fetch ?? fetch)(url, { method: 'GET', headers, cache: 'no-store', redirect: 'error', signal: controller.signal });
        try { active(); } catch (error) { void response.body?.cancel().catch(() => {}); throw error; }
        if (!response.ok || response.redirected || (response.url && response.url !== url)) { await response.body?.cancel().catch(() => {}); return fail(response.status === 401 || response.status === 403 ? 'credentials' : response.status === 429 ? 'rate' : 'unavailable'); }
        const declared = response.headers.get('content-length'); if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > LIMITS.maxResponseBytes)) { await response.body?.cancel().catch(() => {}); return fail('size'); }
        const reader = response.body?.getReader(); if (!reader) return fail('invalid'); const stopReader = () => { void reader.cancel().catch(() => {}); }; controller.signal.addEventListener('abort', stopReader, { once: true });
        const decoder = new TextDecoder('utf-8', { fatal: true }); let providerBytes = 0;
        try { while (true) { const chunk = await reader.read(); active(); if (chunk.done) break; providerBytes += chunk.value.byteLength; if (providerBytes > LIMITS.maxResponseBytes) return fail('size'); responseBody += decoder.decode(chunk.value, { stream: true }); } responseBody += decoder.decode(); }
        finally { controller.signal.removeEventListener('abort', stopReader); void reader.cancel().catch(() => {}); }
        const raw = object(exactJson(responseBody)); const code = scalar(raw.code);
        if (code === null) return fail('invalid');
        if (code !== '0') return fail(['401', '1401', '3005'].includes(code) ? 'credentials' : code === '3011' ? 'input' : 'unavailable');
        if (!Array.isArray(raw.data)) return fail('invalid'); if (raw.data.length > LIMITS.maxRecords) return fail('size');
        const fingerprint = createHash('sha256').update(JSON.stringify([request.ownerId, 'coinstore', request.credentials.apiKey])).digest('hex');
        const records: CoinstoreSourceHistoryRecord[] = raw.data.map((value, row) => {
          const rawRow = object(value), selected: Record<string, string | null> = {}, jsonNumberPaths: string[] = [];
          if (Object.keys(rawRow).length > 1000) return fail('size');
          for (const field of COINSTORE_SOURCE_FIELDS) if (Object.hasOwn(rawRow, field)) { selected[field] = scalar(rawRow[field]); if (rawRow[field] instanceof SourceNumber) jsonNumberPaths.push(`/${field}`); }
          const rawJson = JSON.stringify(selected);
          const sensitive = [request.credentials.apiKey, request.credentials.secret, headers['X-CS-SIGN']];
          if (Object.values(selected).some(value => value !== null && sensitive.some(credential => value.includes(credential)))) return fail('invalid');
          const get = (field: string) => selected[field] ?? null; const identity = get('id') !== null ? 'id' : get('matchId') !== null ? 'matchId' : 'tradeId';
          return { row, sourceId: `coinstore:${fingerprint}:${identity}:${get(identity)}`, sourcePointer: `/data/${row}`, id: get('id'), matchId: get('matchId'), tradeId: get('tradeId'), orderId: get('orderId'), accountId: get('accountId'), instrumentId: get('instrumentId'), baseCurrencyId: get('baseCurrencyId'), quoteCurrencyId: get('quoteCurrencyId'),
            matchTimeRaw: get('matchTime'), matchTimeUnit: 'unverified', timestamp: null, sideRaw: get('side'), side: get('side') === '1' ? 'buy' : get('side') === '-1' ? 'sell' : null,
            execQty: get('execQty'), execAmt: get('execAmt'), fee: get('fee'), feeCurrencyId: get('feeCurrencyId'), feeCurrency: null, sourceUnit: 'execution', normalization: 'source-fields-unverified', symbolAttribution: 'request-only-unverified',
            rawJson, jsonNumberPaths, missingFields: COINSTORE_SOURCE_FIELDS.filter(field => !Object.hasOwn(selected, field)), omittedFieldCount: Object.keys(rawRow).length - Object.keys(selected).length };
        });
        active(); const fetched = now();
        const result = coinstoreSourceHistoryResultSchema.safeParse({ schemaVersion: 1, adapterVersion: COINSTORE_SOURCE_VERSION, ownerId: request.ownerId, exchangeSlug: 'coinstore', adapterId: 'native:coinstore', credentialFingerprint: fingerprint,
          scope: { exchangeSlug: 'coinstore', symbol: request.symbol, pageNum: 1, pageSize: 20 }, requestedAt: new Date(started).toISOString(), fetchedAt: new Date(fetched).toISOString(),
          source: { endpoint: COINSTORE_SOURCE_ENDPOINT, method: 'GET', docs: COINSTORE_SOURCE_DOCS, responseSymbolScope: 'request-only-unverified', accountOwnership: 'api-key-authenticated-not-independently-verified' },
          status: 'single-page', sourceUnit: 'execution', timeBasis: 'source-time-unit-unverified', dateFilter: 'not-applied', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false, coverage: 'unverified', retention: null, providerHasMore: null,
          pageLimitReached: records.length === 20, recordsReceived: records.length, requestsMade: 1, providerBytes, durationMs: fetched - started, numberEncoding: 'source-number-text-with-json-pointers', records });
        if (!result.success) return fail('invalid'); if (new TextEncoder().encode(JSON.stringify(result.data)).byteLength > LIMITS.maxResultBytes) return fail('size'); return result.data;
      })()]);
    } finally { controller.abort(); clearTimeout(timer); deps.signal?.removeEventListener('abort', cancel); if (abortListener) controller.signal.removeEventListener('abort', abortListener); }
  } catch (error) { if (error instanceof CoinstoreSourceHistoryReadError) throw error; return fail('unavailable'); }
  finally { secretBytes?.fill(0); signingKey?.fill(0); request.credentials.apiKey = ''; request.credentials.secret = ''; for (const field of Object.keys(headers)) delete headers[field]; responseBody = ''; }
}

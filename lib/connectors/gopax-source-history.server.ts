import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import {
  GOPAX_SOURCE_VERSION, GOPAX_SOURCE_PROVIDER as PROVIDER, GOPAX_SOURCE_LIMITS as LIMITS,
  GOPAX_SOURCE_FIELDS, GOPAX_SENSITIVE_FIELD, gopaxSourceHistoryRequestSchema,
  gopaxSourceHistoryRecordSchema, gopaxSourceHistoryResultSchema,
  type GopaxSourceHistoryResult,
} from './gopax-source-history';

const errors = {
  input: '고팍스 거래쌍·이전 체결 ID·API 키 입력값을 확인해 주세요.',
  owner: '로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.',
  credentials: '고팍스 API 키의 입력값과 만료 여부를 확인해 주세요.',
  invalid: '고팍스 체결 원문의 식별자·거래쌍·조회 범위를 확인하지 못했어요. 이번 응답은 반영하지 않았어요.',
  unavailable: '고팍스 체결 원자료를 받지 못했어요. 잠시 뒤 다시 조회해 주세요.',
  rate: '고팍스 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.',
  size: '고팍스 응답이 이번 조회 크기나 체결 100건 한도를 넘었어요.',
  timeout: '고팍스 체결 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.',
  aborted: '고팍스 체결 조회를 중단했어요.',
} as const;
export class GopaxSourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof errors) { super(errors[code]); this.name = 'GopaxSourceHistoryReadError'; }
}
export interface GopaxSourceHistoryDependencies {
  authenticatedOwnerId: string;
  /** Synthetic transport seam only. Production uses the native HTTPS transport. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget?: (exchange: 'gopax') => Promise<{ ok: boolean }>;
}
const fail = (code: keyof typeof errors): never => { throw new GopaxSourceHistoryReadError(code); };
class SourceNumber { constructor(readonly text: string) {} }
function exactJson(body: string): unknown {
  try {
    // Duplicate native fields must not disappear before evidence capture.
    const stack: (Set<string> | null)[] = [];
    for (const token of body.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
      const value = token[0];
      if (value === '{') stack.push(new Set());
      else if (value === '[') stack.push(null);
      else if (value === '}' || value === ']') stack.pop();
      else if (/^\s*:/.test(body.slice(token.index! + value.length))) {
        const keys = stack.at(-1), key = JSON.parse(value) as string;
        if (!keys || keys.has(key)) return fail('invalid');
        keys.add(key);
      }
      if (stack.length > 16) return fail('invalid');
    }
    let tokens = 0;
    return JSON.parse(body, (key: string, value: unknown, context?: { source?: string }) => {
      if (++tokens > 100_000 || ['__proto__', 'constructor', 'prototype'].includes(key)) return fail('invalid');
      if (typeof value !== 'number') return value;
      if (!context?.source || context.source.length > 256) return fail('invalid');
      return new SourceNumber(context.source);
    });
  } catch { return fail('invalid'); }
}
function sourceRow(value: unknown, secrets: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof SourceNumber) return fail('invalid');
  let nodes = 0;
  const jsonNumberPaths: string[] = [];
  const containsSecret = (text: string) => secrets.some(secret => secret && text.includes(secret));
  const walk = (item: unknown, pointer: string, depth: number): unknown => {
    if (++nodes > 4096 || depth > 12) return fail('size');
    if (item instanceof SourceNumber) {
      if (containsSecret(item.text)) return fail('invalid');
      jsonNumberPaths.push(pointer); return item.text;
    }
    if (typeof item === 'string') {
      if (item.length > 16_384) return fail('size');
      if (containsSecret(item)) return fail('invalid');
      return item;
    }
    if (Array.isArray(item)) return item.map((child, i) => walk(child, `${pointer}/${i}`, depth + 1));
    if (item && typeof item === 'object') {
      const output: Record<string, unknown> = Object.create(null);
      for (const [key, child] of Object.entries(item)) {
        if (key.length > 128 || ['__proto__', 'constructor', 'prototype'].includes(key) || GOPAX_SENSITIVE_FIELD.test(key) || containsSecret(key)) return fail('invalid');
        output[key] = walk(child, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1);
      }
      return output;
    }
    if (item === null || typeof item === 'boolean') return item;
    return fail('invalid');
  };
  const raw = walk(value, '', 0) as Record<string, unknown>, rawJson = JSON.stringify(raw);
  if (Buffer.byteLength(rawJson, 'utf8') > 65_536 || jsonNumberPaths.length > 2048) return fail('size');
  return { raw, rawJson, jsonNumberPaths };
}

/** One recent native fill page. No account-ID inference, deep search or economic normalization. */
export async function readGopaxSourceHistory(rawRequest: unknown, deps: GopaxSourceHistoryDependencies): Promise<GopaxSourceHistoryResult> {
  const parsed = gopaxSourceHistoryRequestSchema.safeParse(rawRequest);
  if (!parsed.success) return fail('input');
  const request = parsed.data;
  let secretBytes: Buffer | undefined, body = '';
  const headers: Record<string, string> = {};
  const init: RequestInit = { method: 'GET', headers, cache: 'no-store', redirect: 'error' };
  try {
    if (!z.string().guid().safeParse(deps?.authenticatedOwnerId).success || request.ownerId !== deps.authenticatedOwnerId) return fail('owner');
    secretBytes = Buffer.from(request.credentials.secret, 'base64');
    if (!secretBytes.length || secretBytes.toString('base64') !== request.credentials.secret) return fail('input');
    const now = deps.now ?? Date.now, started = now();
    if (!Number.isSafeInteger(started) || started < 1_000_000_000_000 || started > 9_999_999_999_999) return fail('input');
    const controller = new AbortController();
    const cancel = () => controller.abort(new GopaxSourceHistoryReadError('aborted'));
    if (deps.signal?.aborted) return fail('aborted');
    deps.signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new GopaxSourceHistoryReadError('timeout')), LIMITS.maxDurationMs);
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    const active = () => {
      controller.signal.throwIfAborted();
      const clock = now();
      if (!Number.isSafeInteger(clock) || clock < started || clock - started >= LIMITS.maxDurationMs) return fail('timeout');
    };
    try {
      const work = (async () => {
        if (deps.requestBudget && !(await deps.requestBudget('gopax')).ok) return fail('rate');
        active();
        const signedAt = now();
        if (!Number.isSafeInteger(signedAt) || signedAt < started || signedAt - started >= LIMITS.maxDurationMs) return fail('timeout');
        const timestamp = String(signedAt);
        // Current /API/ contract: only GET /orders includes the query in its signature.
        const signature = createHmac('sha512', secretBytes!).update(`t${timestamp}GET${PROVIDER.path}`, 'utf8').digest('base64');
        const query = new URLSearchParams({ tradingPairName: request.symbol, limit: '100', deepSearch: 'false' });
        if (request.pastmax !== null) query.set('pastmax', request.pastmax);
        const url = `${PROVIDER.endpoint}?${query}`;
        Object.assign(headers, { Accept: 'application/json', 'api-key': request.credentials.apiKey, timestamp, signature });
        init.signal = controller.signal;
        const response = await (deps.fetch ?? fetchSourceHttps)(url, init);
        try { active(); } catch (error) { void response.body?.cancel().catch(() => {}); throw error; }
        if (response.status !== 200 || response.redirected || (response.url && response.url !== url)) {
          void response.body?.cancel().catch(() => {});
          return fail(response.status === 401 || response.status === 403 ? 'credentials' : response.status === 429 ? 'rate' : 'unavailable');
        }
        const declared = response.headers.get('content-length');
        if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > LIMITS.maxResponseBytes)) {
          void response.body?.cancel().catch(() => {}); return fail('size');
        }
        const reader = response.body?.getReader();
        if (!reader) return fail('invalid');
        const stop = () => { void reader.cancel().catch(() => {}); };
        controller.signal.addEventListener('abort', stop, { once: true });
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let providerBytes = 0;
        try {
          while (true) {
            const chunk = await reader.read(); active();
            if (chunk.done) break;
            providerBytes += chunk.value.byteLength;
            if (providerBytes > LIMITS.maxResponseBytes) return fail('size');
            body += decoder.decode(chunk.value, { stream: true });
          }
          body += decoder.decode();
        } finally { controller.signal.removeEventListener('abort', stop); void reader.cancel().catch(() => {}); }
        const data = exactJson(body);
        if (!Array.isArray(data)) return fail('invalid');
        if (data.length > LIMITS.maxRecords) return fail('size');
        const credentialFingerprint = createHash('sha256').update(JSON.stringify([request.ownerId, 'gopax', request.credentials.apiKey])).digest('hex');
        const records = data.map((value, row) => {
          const source = sourceRow(value, [request.credentials.apiKey, request.credentials.secret, signature]);
          const field = (key: string) => source.raw[key] ?? null;
          const record = gopaxSourceHistoryRecordSchema.safeParse({
            row, sourceId: `gopax:${credentialFingerprint}:${request.symbol}:trade:${field('id')}`,
            sourcePointer: `/${row}`, sourceUnit: 'execution', tradeId: field('id'), orderId: field('orderId'), symbol: field('tradingPairName'),
            sideRaw: field('side'), side: field('side') === 'buy' || field('side') === 'sell' ? field('side') : null,
            baseAmount: field('baseAmount'), quoteAmount: field('quoteAmount'), price: field('price'), fee: field('fee'),
            feeAsset: field('feeAsset'), sourceTimeRaw: field('timestamp'), positionRaw: field('position'),
            rawJson: source.rawJson, jsonNumberPaths: source.jsonNumberPaths,
            missingFields: GOPAX_SOURCE_FIELDS.filter(key => !Object.hasOwn(source.raw, key)),
          });
          if (!record.success) return fail('invalid');
          return record.data;
        });
        active();
        const fetched = now();
        const evidence = {
          schemaVersion: 1, adapterVersion: GOPAX_SOURCE_VERSION, adapterId: 'native:gopax',
          ownerId: request.ownerId, exchangeSlug: 'gopax', credentialFingerprint,
          scope: { exchangeSlug: 'gopax', symbol: request.symbol, pastmax: request.pastmax, limit: 100, deepSearch: false },
          requestedAt: new Date(started).toISOString(), fetchedAt: new Date(fetched).toISOString(),
          source: { endpoint: PROVIDER.endpoint, method: 'GET', documentation: PROVIDER.documentation,
            authentication: PROVIDER.authentication, accountOwnership: 'api-key-authenticated-not-independently-verified',
            signatureBasis: 'timestamp-method-path-no-query-hmac-sha512' },
          status: 'single-page', sourceUnit: 'execution', coverage: 'incomplete', dateFilter: 'not-applied', retention: 'provider-recent-month',
          timeBasis: 'source-time-unverified', permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false,
          providerHasMore: null, nextPastmax: records.reduce<string | null>((min, row) => min === null || BigInt(row.tradeId) < BigInt(min) ? row.tradeId : min, null),
          pageLimitReached: records.length === LIMITS.maxRecords, recordsReceived: records.length, requestsMade: 1,
          providerBytes, durationMs: fetched - started, numberEncoding: 'source-number-text-with-json-pointers', records,
        };
        if (Buffer.byteLength(JSON.stringify(evidence), 'utf8') > LIMITS.maxResultBytes) return fail('size');
        const result = gopaxSourceHistoryResultSchema.safeParse(evidence);
        if (!result.success) return fail('invalid');
        const output = JSON.stringify(result.data);
        if (Buffer.byteLength(output, 'utf8') > LIMITS.maxResultBytes) return fail('size');
        if ([request.credentials.apiKey, request.credentials.secret, signature].some(secret => secret && output.includes(secret))) return fail('invalid');
        return result.data;
      })();
      return await Promise.race([work, aborted]);
    } finally {
      controller.abort(); clearTimeout(timer); deps.signal?.removeEventListener('abort', cancel);
      if (onAbort) controller.signal.removeEventListener('abort', onAbort);
    }
  } catch (error) {
    if (error instanceof GopaxSourceHistoryReadError) throw error;
    if (error instanceof HttpsSourceTransportError && (error.code === 'size' || error.code === 'timeout')) return fail(error.code);
    return fail('unavailable');
  } finally {
    secretBytes?.fill(0); request.credentials.apiKey = ''; request.credentials.secret = '';
    for (const key of Object.keys(headers)) delete headers[key];
    init.body = undefined; body = '';
  }
}

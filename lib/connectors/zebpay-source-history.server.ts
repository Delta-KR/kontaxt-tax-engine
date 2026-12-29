import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { checkRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { fetchSourceHttps, HttpsSourceTransportError } from './https-source-transport.server';
import {
  ZEBPAY_SOURCE_HISTORY_PROVIDER as PROVIDER, ZEBPAY_SOURCE_HISTORY_LIMITS as LIMITS, ZEBPAY_ORDER_FIELDS, ZEBPAY_FILL_FIELDS,
  zebpaySourceHistoryRequestSchema, zebpaySourceHistoryResultSchema, zebpaySourceHistoryRecordSchema, zebpaySourceHistoryTimeRange,
  type ZebpaySourceHistoryRequest, type ZebpaySourceHistoryResult, type ZebpaySourceHistoryRecord, type ZebpaySourceHistoryFill, type ZebpaySourceHistoryCoverage,
} from './zebpay-source-history';
const messages = {
  input: 'ZebPay 거래쌍·주문 상태·조회 기간과 읽기 전용 API 키를 확인해 주세요.',
  owner: '로그인 계정이 바뀌었어요. 현재 계정에서 다시 조회해 주세요.',
  credentials: 'ZebPay API 키의 읽기 권한·시크릿·IP 설정을 확인해 주세요.',
  invalid: 'ZebPay 주문의 거래쌍·식별자·체결 원문을 확인하지 못했어요. 이번 결과는 반영하지 않았어요.',
  unavailable: 'ZebPay 주문 원자료를 받지 못했어요. 잠시 뒤 다시 조회해 주세요.',
  rate: 'ZebPay 조회 한도에 도달했어요. 잠시 뒤 다시 조회해 주세요.',
  size: 'ZebPay 주문 응답이 이번 조회 크기 한도를 넘었어요.',
  timeout: 'ZebPay 주문 조회 시간이 지났어요. 잠시 뒤 다시 조회해 주세요.',
  aborted: 'ZebPay 주문 조회를 중단했어요.',
} as const;
export class ZebpaySourceHistoryReadError extends Error {
  constructor(readonly code: keyof typeof messages) { super(messages[code]); this.name = 'ZebpaySourceHistoryReadError'; }
}
export interface ZebpaySourceHistoryDependencies {
  authenticatedOwnerId: string;
  /** Tests only. Production always uses native HTTPS, without patched fetch telemetry. */
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget?: (provider: 'zebpay') => Promise<{ ok: boolean; reset?: number }>;
}
const fail = (code: keyof typeof messages): never => { throw new ZebpaySourceHistoryReadError(code); };
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
class SourceNumber { constructor(readonly text: string) {} }
function exactJson(body: string): unknown {
  let count = 0;
  try {
    return JSON.parse(body, (key: string, value: unknown, context?: { source?: string }) => {
      if (++count > 100_000 || ['__proto__', 'constructor', 'prototype'].includes(key)) return fail('invalid');
      if (typeof value !== 'number') return value;
      if (!context?.source || context.source.length > 256) return fail('invalid');
      return new SourceNumber(context.source);
    });
  } catch { return fail('invalid'); }
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof SourceNumber) return fail('invalid');
  return value as Record<string, unknown>;
}
function scalar(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = value instanceof SourceNumber ? value.text : value;
  if (typeof text !== 'string' || text.length < 1 || text.length > 256 || /[\u0000-\u001f\u007f]/.test(text)) return fail('invalid');
  return text;
}
function selected(raw: Record<string, unknown>, fields: readonly string[], secrets: string[]) {
  const out: Record<string, string | boolean | null> = {}, jsonNumberPaths: string[] = [];
  if (Object.keys(raw).length > 1000) return fail('size');
  for (const field of fields) if (Object.hasOwn(raw, field)) {
    const value = raw[field];
    if (field === 'isMaker' && value !== null && typeof value !== 'boolean') return fail('invalid');
    out[field] = field === 'isMaker' ? value as boolean | null : scalar(value);
    if (value instanceof SourceNumber) jsonNumberPaths.push(`/${field}`);
    if (typeof out[field] === 'string' && secrets.some(s => s && (out[field] as string).includes(s))) return fail('invalid');
  }
  return { value: out, rawJson: JSON.stringify(out), jsonNumberPaths, missingFields: fields.filter(f => !Object.hasOwn(out, f)), omittedFieldCount: Object.keys(raw).length - Object.keys(out).length };
}
function order(raw: Record<string, unknown>, secrets: string[]) {
  const { value, ...source } = selected(raw, ZEBPAY_ORDER_FIELDS, secrets);
  const get = (key: string) => (value[key] ?? null) as string | null;
  return {
    orderId: get('orderId')!, clientOrderId: get('clientOrderId'), symbol: get('symbol')!, sideRaw: get('side'), side: get('side') === 'BUY' ? 'buy' as const : get('side') === 'SELL' ? 'sell' as const : null,
    orderTypeRaw: get('type'), timeInForceRaw: get('timeInForce'), statusRaw: get('status'), orderAmount: get('amount'), orderPrice: get('price'), filledAmount: get('filled'), remainingAmount: get('remaining'), quoteOrderAmount: get('quoteOrderAmount'), avgExecutedPrice: get('avgExecutedPrice'),
    fees: get('fees'), tax: get('tax'), tds: get('tds'), feeCurrency: get('feeCurrency'), sourceTimeRaw: get('timestamp'), timestamp: null,
    timeBasis: 'source-unit-and-event-unverified' as const, sourceAmountUnits: 'unverified' as const, economicValidation: 'unverified' as const, ...source,
  };
}
function envelope(value: unknown) {
  const source = object(value);
  if (scalar(source.statusCode) !== '200' || Object.hasOwn(source, 'error') || source.success === false) return fail('invalid');
  return object(source.data);
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason instanceof ZebpaySourceHistoryReadError ? signal.reason : new ZebpaySourceHistoryReadError('timeout'));
    if (signal.aborted) { void promise.catch(() => undefined); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}
/** One source page and up to five fill detail responses; no arithmetic or tax imports. */
export async function readZebpaySourceHistory(rawRequest: unknown, deps: ZebpaySourceHistoryDependencies): Promise<ZebpaySourceHistoryResult> {
  let input: ZebpaySourceHistoryRequest | undefined;
  const secrets: string[] = [], inits: RequestInit[] = [];
  let secretBytes: Buffer | undefined, cancel: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  try {
    const parsed = zebpaySourceHistoryRequestSchema.safeParse(rawRequest); if (!parsed.success) return fail('input'); input = parsed.data;
    if (!deps?.authenticatedOwnerId || deps.authenticatedOwnerId !== input.ownerId) return fail('owner');
    const now = deps.now ?? Date.now, started = now(), range = zebpaySourceHistoryTimeRange(input, started);
    if (!range) return fail('input');
    if (deps.signal?.aborted) return fail('aborted');
    cancel = () => controller.abort(new ZebpaySourceHistoryReadError('aborted'));
    deps.signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => controller.abort(new ZebpaySourceHistoryReadError('timeout')), LIMITS.maxDurationMs);
    const signal = controller.signal;
    const active = () => {
      if (signal.aborted) throw signal.reason;
      const current = now();
      if (!Number.isSafeInteger(current) || current < started || current - started >= LIMITS.maxDurationMs) return fail('timeout');
    };
    secrets.push(input.credentials.apiKey, input.credentials.secret, encodeURIComponent(input.credentials.apiKey), encodeURIComponent(input.credentials.secret));
    secretBytes = Buffer.from(input.credentials.secret, 'utf8');
    const fingerprint = sha(JSON.stringify([input.ownerId, 'zebpay', input.credentials.apiKey]));
    let requestsMade = 0, providerBytes = 0;
    const fetcher = deps.fetch ?? fetchSourceHttps;
    async function read(path: string, params: Record<string, string>) {
      active();
      // Reserve a full per-response allowance before starting another detail.
      // This prevents aggregate exhaustion from invalidating already-read rows.
      if (providerBytes + LIMITS.maxResponseBytes > LIMITS.maxProviderBytes) return fail('size');
      const callController = new AbortController(), callSignal = AbortSignal.any([signal, callController.signal]);
      const callTimer = setTimeout(() => callController.abort(new ZebpaySourceHistoryReadError('timeout')), Math.max(1, Math.min(LIMITS.requestTimeoutMs, started + LIMITS.maxDurationMs - now())));
      const headers: Record<string, string> = { Accept: 'application/json' };
      const init: RequestInit = { method: 'GET', headers, redirect: 'error', cache: 'no-store', signal: callSignal }; inits.push(init);
      try {
        const budget = await bounded(deps.requestBudget ? deps.requestBudget('zebpay') : checkRateLimit('exchange:zebpay', getExchangeRequestRateLimit()), callSignal);
        active(); if (!budget.ok) return fail('rate');
        if (requestsMade >= LIMITS.maxRequests) return fail('rate');
        // Normative docs: generate the exact query once. Official Node helper calls
        // Date.now twice; its staging host/plural fills path are not the REST contract.
        const query = new URLSearchParams({ ...params, timestamp: String(now()) }).toString();
        const signature = createHmac('sha256', secretBytes!).update(query, 'utf8').digest('hex');
        secrets.push(signature);
        headers['x-auth-apikey'] = input!.credentials.apiKey; headers['x-auth-signature'] = signature;
        const url = `${PROVIDER.origin}${path}?${query}`;
        requestsMade++;
        const pending = fetcher(url, init);
        // An injected transport can ignore abort. Cancel any late body instead of
        // retaining a live stream after the public call has returned.
        void pending.then(response => { if (callSignal.aborted) void response.body?.cancel().catch(() => undefined); }, () => undefined);
        const response = await bounded(pending, callSignal);
        try { active(); } catch (error) { void response.body?.cancel().catch(() => undefined); throw error; }
        const stopBody = () => { void response.body?.cancel().catch(() => undefined); };
        if (!response.ok || response.redirected || (response.url && response.url !== url)) {
          stopBody(); return fail(response.status === 401 || response.status === 403 ? 'credentials' : response.status === 429 ? 'rate' : 'unavailable');
        }
        const declared = response.headers.get('content-length');
        if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > LIMITS.maxResponseBytes)) { stopBody(); return fail('size'); }
        const reader = response.body?.getReader(); if (!reader) return fail('invalid');
        const stop = () => { void reader.cancel().catch(() => undefined); };
        callSignal.addEventListener('abort', stop, { once: true });
        const decoder = new TextDecoder('utf-8', { fatal: true }); let body = '', bytes = 0;
        try {
          while (true) {
            const chunk = await bounded(reader.read(), callSignal); active(); if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > LIMITS.maxResponseBytes) return fail('size');
            // Count accepted chunks only; an oversized rejected chunk is not retained.
            providerBytes += chunk.value.byteLength;
            body += decoder.decode(chunk.value, { stream: true });
          }
          body += decoder.decode();
          const documentHash = sha(JSON.stringify([fingerprint, path, params, body]));
          const data = envelope(exactJson(body)); active();
          return { data, documentHash, receivedAt: now() };
        } finally { callSignal.removeEventListener('abort', stop); void reader.cancel().catch(() => undefined); body = ''; }
      } catch (error) {
        if (error instanceof ZebpaySourceHistoryReadError) throw error;
        if (error instanceof HttpsSourceTransportError && (error.code === 'size' || error.code === 'timeout')) return fail(error.code);
        return fail('unavailable');
      } finally {
        clearTimeout(callTimer); callController.abort(); for (const key of Object.keys(headers)) delete headers[key];
      }
    }
    const { data: pageData, documentHash, receivedAt } = await read(PROVIDER.ordersPath, {
      symbol: input.symbol, status: input.orderStatus, currentPage: '1', pageSize: '20', startTime: String(range.startTime), endTime: String(range.endTime),
    });
    if (!Array.isArray(pageData.items)) return fail('invalid');
    if (pageData.items.length > LIMITS.maxOrders) return fail('size');
    const pageSource = selected(pageData, ['currentPage', 'pageSize', 'totalNum', 'totalPage'], secrets);
    const records: ZebpaySourceHistoryRecord[] = pageData.items.map((raw, row) => ({
      ...order(object(raw), secrets), row, sourceUnit: 'order', sourceId: `zebpay:document:${documentHash}:/data/items/${row}`, sourcePointer: `/data/items/${row}`, documentHash,
      identityBasis: 'response-document-and-pointer-not-persistent-deduplication', detailStatus: 'not-requested', detail: null, fills: null,
    }));
    // Validate the entire list before making any order-specific requests.
    if (new Set(records.map(r => r.orderId)).size !== records.length || records.some(r => r.symbol !== input!.symbol || !zebpaySourceHistoryRecordSchema.safeParse(r).success)) return fail('invalid');
    const pageValue = pageSource.value;
    for (const [key, value] of Object.entries(pageValue)) if (value !== null && (typeof value !== 'string' || !/^\d{1,128}$/.test(value))) return fail('invalid');
    if ((pageValue.currentPage != null && pageValue.currentPage !== '1') || (pageValue.pageSize != null && pageValue.pageSize !== '20')) return fail('invalid');
    const reportedTotal = (pageValue.totalNum ?? null) as string | null, reportedPages = (pageValue.totalPage ?? null) as string | null;
    if ((reportedTotal !== null && BigInt(reportedTotal) < BigInt(records.length)) || (reportedPages === '0' && records.length > 0)) return fail('invalid');
    let stoppedReason: ZebpaySourceHistoryCoverage['stoppedReason'] = null;
    let lastSuccessfulAt = receivedAt;
    for (const record of records.slice(0, LIMITS.maxDetails)) {
      const requestsBeforeDetail = requestsMade;
      try {
        const detail = await read(PROVIDER.fillsPath, { orderId: record.orderId });
        const source = order(detail.data, secrets);
        if (source.orderId !== record.orderId || source.symbol !== record.symbol || source.sideRaw !== record.sideRaw) return fail('invalid');
        const rawFills = detail.data.fills;
        if (rawFills !== undefined && rawFills !== null && !Array.isArray(rawFills)) return fail('invalid');
        if (Array.isArray(rawFills) && rawFills.length > 10_000) return fail('size');
        const fills = Array.isArray(rawFills) ? rawFills.slice(0, LIMITS.maxFillsPerOrder).map((raw, index): ZebpaySourceHistoryFill => {
          const { value, ...rawSource } = selected(object(raw), ZEBPAY_FILL_FIELDS, secrets), get = (key: string) => (value[key] ?? null) as string | null;
          const pointer = `/data/fills/${index}`;
          return { sourceId: `zebpay:document:${detail.documentHash}:${pointer}`, sourceUnit: 'execution', sourcePointer: pointer, documentHash: detail.documentHash,
            identityBasis: 'response-document-and-pointer-not-persistent-deduplication', exchangeFillId: null,
            amount: get('amount'), price: get('price'), cost: get('cost'), fees: get('fees'), intradayFees: get('intradayFees'), tax: get('tax'), tds: get('tds'), totalFees: get('totalFees'), feeCurrency: get('feeCurrency'),
            sourceTimeRaw: get('createdAt'), timestamp: null, timeBasis: 'source-unit-and-event-unverified', isMaker: (value.isMaker ?? null) as boolean | null,
            sourceAmountUnits: 'unverified', economicValidation: 'unverified', ...rawSource };
        }) : null;
        const next = { ...record, detailStatus: 'read' as const, detail: { ...source, documentHash: detail.documentHash, fillsReceived: Array.isArray(rawFills) ? rawFills.length : null }, fills };
        if (!zebpaySourceHistoryRecordSchema.safeParse(next).success) return fail('invalid');
        Object.assign(record, next); lastSuccessfulAt = detail.receivedAt;
      } catch (error) {
        if (!(error instanceof ZebpaySourceHistoryReadError) || error.code === 'invalid' || error.code === 'aborted' || error.code === 'input' || error.code === 'owner') throw error;
        if (requestsMade > requestsBeforeDetail) record.detailStatus = 'unavailable';
        stoppedReason = error.code; break;
      }
    }
    if (deps.signal?.aborted) return fail('aborted');
    // Snapshot time describes data successfully received, not a later failed
    // detail or timer scheduling delay. Do not clamp wall time to a fake deadline.
    const fetched = lastSuccessfulAt, finished = now();
    if (!Number.isSafeInteger(finished) || finished < fetched || fetched < started || fetched - started > LIMITS.maxDurationMs) return fail('timeout');
    const detailsRequested = records.filter(r => r.detailStatus !== 'not-requested').length;
    const fillsReceived = records.reduce((n, r) => n + (r.detail?.fillsReceived ?? 0), 0), fillsReturned = records.reduce((n, r) => n + (r.fills?.length ?? 0), 0);
    const result = zebpaySourceHistoryResultSchema.safeParse({
      schemaVersion: 1, adapterVersion: PROVIDER.adapterVersion, adapterId: PROVIDER.adapterId, ownerId: input.ownerId, exchangeSlug: 'zebpay', credentialFingerprint: fingerprint,
      scope: { exchangeSlug: 'zebpay', symbol: input.symbol, startDate: input.startDate, endDate: input.endDate, orderStatus: input.orderStatus }, requestedAt: new Date(started).toISOString(), fetchedAt: new Date(fetched).toISOString(), timestampBasis: 'last-successful-source-response',
      source: { origin: PROVIDER.origin, ordersPath: PROVIDER.ordersPath, fillsPath: PROVIDER.fillsPath, method: 'GET', documentation: PROVIDER.documentation, queryTimeUnit: 'milliseconds', startTime: range.startTime, endTime: range.endTime, accountOwnership: 'api-key-authenticated-not-independently-verified', orderStatusFilter: 'provider-query-only' },
      status: 'partial', sourceUnit: 'order', coverage: {
        complete: false, mode: 'first-order-page-with-bounded-order-fills', ordersReceived: records.length, pageLimitReached: records.length === LIMITS.maxOrders,
        providerHasMore: reportedPages !== null ? BigInt(reportedPages) > 1n : reportedTotal !== null ? BigInt(reportedTotal) > BigInt(records.length) : null, reportedTotal, reportedPages,
        detailsRequested, detailsRead: records.filter(r => r.detailStatus === 'read').length, detailsUnknown: records.filter(r => r.detailStatus !== 'not-requested' && r.fills === null).length, detailsNotRequested: records.length - detailsRequested,
        fillsReceived, fillsReturned, fillsTruncated: fillsReceived > fillsReturned, stoppedReason, timeFilter: 'provider-query-only-event-time-unverified', ordering: 'provider-order-unspecified', retentionDays: null,
      },
      permissionVerification: 'not-verified', connectorValidation: 'synthetic-only', economicValidation: 'unverified', taxImport: false, numberEncoding: 'source-number-text-with-json-pointers', requestsMade, providerBytes, durationMs: fetched - started,
      page: { documentHash, rawJson: pageSource.rawJson, jsonNumberPaths: pageSource.jsonNumberPaths }, records,
    });
    if (!result.success) return fail('invalid');
    const output = JSON.stringify(result.data);
    if (Buffer.byteLength(output, 'utf8') > LIMITS.maxResultBytes) return fail('size');
    if (secrets.some(s => s && output.includes(s))) return fail('invalid');
    return result.data;
  } catch (error) {
    if (error instanceof ZebpaySourceHistoryReadError) throw error;
    return fail('unavailable');
  } finally {
    controller.abort(); if (timer) clearTimeout(timer); if (cancel) deps.signal?.removeEventListener('abort', cancel);
    secretBytes?.fill(0); if (input) { input.credentials.apiKey = ''; input.credentials.secret = ''; }
    secrets.fill('');
    for (const init of inits) for (const key of Object.keys(init.headers ?? {})) delete (init.headers as Record<string, string>)[key];
  }
}

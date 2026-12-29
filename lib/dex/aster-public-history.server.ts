import 'server-only';
import { createHash } from 'node:crypto';
import {
  ASTER_PUBLIC_DATE_NOTICE, ASTER_PUBLIC_INFO_URL, ASTER_PUBLIC_MAX_BYTES, ASTER_PUBLIC_MAX_RECEIVED,
  ASTER_PUBLIC_MAX_RECORDS, ASTER_PUBLIC_METHOD, ASTER_PUBLIC_SOURCE_LABEL, ASTER_PUBLIC_VERSION,
  asterPublicRecordSchema, asterPublicRequestSchema, asterPublicResultSchema, asterPublicScopeSchema,
  asterPublicTimeRange, type AsterPublicResult,
} from './aster-public-history';

export class AsterPublicReadError extends Error {}
const invalid = () => new AsterPublicReadError('Aster 공개 응답의 주소·기간·체결 내용을 확인하지 못했어요. 이번 자료는 반영하지 않았어요.');
const limitError = () => new AsterPublicReadError('Aster 응답이 이번 조회 한도를 넘었어요. 기간을 짧게 골라 주세요.');
const timeoutError = () => new AsterPublicReadError('Aster 공개 조회 시간이 초과됐어요. 잠시 후 다시 조회해 주세요.');
class ExactNumber { constructor(readonly source: string) {} }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof ExactNumber) throw invalid();
  return value as Record<string, unknown>;
}
function nullableScalar(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (value instanceof ExactNumber) return value.source;
  if (typeof value !== 'string') throw invalid();
  return value;
}
function nullableInteger(value: unknown): number | null {
  const source = nullableScalar(value);
  if (source === null) return null;
  if (!/^\d{1,16}$/.test(source)) throw invalid();
  const n = Number(source);
  if (!Number.isSafeInteger(n)) throw invalid();
  return n;
}
/** Bound nesting and reject duplicate JSON keys before JSON.parse discards evidence. */
function validateJson(text: string) {
  let i = 0, nodes = 0;
  const space = () => { while (i < text.length && /[\x20\t\r\n]/.test(text[i])) i++; };
  function string(): string {
    const start = i++;
    while (i < text.length) {
      const c = text[i++];
      if (c === '\\') { i++; continue; }
      if (c === '"') {
        if (i - start > 16_384) throw limitError();
        return JSON.parse(text.slice(start, i)) as string;
      }
    }
    throw invalid();
  }
  function value(depth: number): void {
    if (++nodes > 40_000 || depth > 16) throw limitError();
    space();
    if (text[i] === '"') { string(); return; }
    if (text[i] === '{') {
      i++; space(); const keys = new Set<string>();
      if (text[i] === '}') { i++; return; }
      while (i < text.length) {
        space(); if (text[i] !== '"') throw invalid();
        const key = string();
        if (keys.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw invalid();
        keys.add(key); space(); if (text[i++] !== ':') throw invalid(); value(depth + 1); space();
        const separator = text[i++]; if (separator === '}') return; if (separator !== ',') throw invalid();
      }
    } else if (text[i] === '[') {
      i++; space(); if (text[i] === ']') { i++; return; }
      while (i < text.length) {
        value(depth + 1); space(); const separator = text[i++]; if (separator === ']') return; if (separator !== ',') throw invalid();
      }
    } else {
      const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
      if (!token) throw invalid(); i += token[0].length; return;
    }
    throw invalid();
  }
  value(0); space(); if (i !== text.length) throw invalid();
}
function parseExact(text: string): unknown {
  validateJson(text);
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value;
    if (!context?.source || context.source.length > 128) throw invalid();
    return new ExactNumber(context.source);
  }) as unknown;
}
function sourceRow(row: Record<string, unknown>) {
  const selected: Record<string, unknown> = {}, jsonNumberPaths: string[] = [];
  for (const key of ['symbol', 'side', 'price', 'qty', 'time']) {
    const v = row[key]; if (v === undefined) continue;
    if (v instanceof ExactNumber) { selected[key] = v.source; jsonNumberPaths.push(`/${key}`); }
    else selected[key] = v;
  }
  return { rawJson: JSON.stringify(selected), jsonNumberPaths };
}
function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(timeoutError());
    if (signal.aborted) { void promise.catch(() => {}); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then((v) => { signal.removeEventListener('abort', abort); resolve(v); },
      (e) => { signal.removeEventListener('abort', abort); reject(e); });
  });
}
export interface AsterPublicReadDependencies {
  expectedOwnerId: string;
  fetch?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  requestBudget?: () => Promise<{ ok: boolean }>;
}
/** One public spot-only method. No wallet keys, signatures, private data access or provider writes. */
export async function readAsterPublicHistory(rawRequest: unknown, deps: AsterPublicReadDependencies): Promise<AsterPublicResult> {
  const input = asterPublicRequestSchema.safeParse(rawRequest);
  if (!input.success || input.data.ownerId !== deps.expectedOwnerId) throw new AsterPublicReadError('로그인 계정과 Aster 공개 주소를 확인해 주세요.');
  const request = input.data, now = deps.now ?? Date.now;
  const range = asterPublicTimeRange(request, now());
  if (!range) throw new AsterPublicReadError(ASTER_PUBLIC_DATE_NOTICE);
  const scope = asterPublicScopeSchema.parse({ address: request.address, startDate: request.startDate, endDate: request.endDate, ...(request.symbol === undefined ? {} : { symbol: request.symbol }) });
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15_000);
  const signal = deps.signal ? AbortSignal.any([controller.signal, deps.signal]) : controller.signal;
  try {
    if (signal.aborted) throw timeoutError();
    if (deps.requestBudget && !(await bounded(deps.requestBudget(), signal)).ok) throw new AsterPublicReadError('공개 주소 조회 요청이 많았어요. 1분 뒤 다시 조회해 주세요.');
    if (signal.aborted) throw timeoutError();
    const response = await bounded((deps.fetch ?? fetch)(ASTER_PUBLIC_INFO_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: ASTER_PUBLIC_METHOD, params: [request.address, request.symbol ?? null, range.startTime, range.endTime, 'latest'] }),
    }), signal);
    if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new AsterPublicReadError('Aster에서 공개 자료를 받지 못했어요. 잠시 후 다시 조회해 주세요.'); }
    const reader = response.body?.getReader(); if (!reader) throw invalid();
    let size = 0, body = ''; const decoder = new TextDecoder('utf-8', { fatal: true });
    try {
      while (true) {
        const chunk = await bounded(reader.read(), signal); if (chunk.done) break;
        size += chunk.value.byteLength; if (size > ASTER_PUBLIC_MAX_BYTES) throw limitError();
        body += decoder.decode(chunk.value, { stream: true });
      }
      body += decoder.decode();
    } finally { void reader.cancel().catch(() => {}); }
    if (signal.aborted) throw timeoutError();
    const envelope = object(parseExact(body));
    if (envelope.jsonrpc !== '2.0' || !(envelope.id instanceof ExactNumber) || envelope.id.source !== '1' ||
      (envelope.error !== null && envelope.error !== undefined)) throw invalid();
    const result = object(envelope.result);
    if (typeof result.address !== 'string' || result.address.toLowerCase() !== request.address) throw invalid();
    const privacy = nullableScalar(result.accountPrivacy);
    if (privacy !== null && privacy !== 'enabled' && privacy !== 'disabled') throw invalid();
    const actualRange = { startTime: nullableInteger(result.startTime), endTime: nullableInteger(result.endTime) };
    const available = result.fills !== undefined && result.fills !== null;
    if (available && (!Array.isArray(result.fills) || result.fills.length > ASTER_PUBLIC_MAX_RECEIVED)) throw invalid();
    const source = available ? result.fills as unknown[] : [];
    const fetchedAt = new Date(now()).toISOString();
    const sourceDocumentId = createHash('sha256').update(JSON.stringify({ ownerId: request.ownerId, scope, fetchedAt, source: ASTER_PUBLIC_METHOD })).update('\n').update(body).digest('hex');
    const records: AsterPublicResult['records'] = [];
    for (const [i, entry] of source.entries()) {
      const row = object(entry), side = nullableScalar(row.side), nativeSymbol = nullableScalar(row.symbol);
      if (side !== null && side !== 'BUY' && side !== 'SELL') throw invalid();
      const record = asterPublicRecordSchema.parse({
        sourceId: `aster-public:${sourceDocumentId}:${i}`, sourceRow: i,
        symbol: nativeSymbol, side: side === null ? null : side === 'BUY' ? 'buy' : 'sell',
        price: nullableScalar(row.price), amount: nullableScalar(row.qty), timestamp: nullableInteger(row.time),
        id: null, orderId: null, fee: null, feeCurrency: null, base: null, quote: null,
        ...sourceRow(row), normalization: 'source-fields-unverified',
      });
      if ((request.symbol !== undefined && record.symbol !== null && record.symbol !== request.symbol) ||
        (record.timestamp !== null && (record.timestamp < (actualRange.startTime ?? range.startTime) || record.timestamp > (actualRange.endTime ?? range.endTime)))) throw invalid();
      // Validate every source row before applying the display cap, including omitted rows.
      if (i < ASTER_PUBLIC_MAX_RECORDS) records.push(record);
    }
    const output = asterPublicResultSchema.parse({
      schemaVersion: 1, ownerId: request.ownerId, provider: 'aster', adapterVersion: ASTER_PUBLIC_VERSION,
      sourceLabel: ASTER_PUBLIC_SOURCE_LABEL, sourceMethod: ASTER_PUBLIC_METHOD, networkChainId: null,
      scope, requestedRange: range, actualRange, fetchedAt, sourceDocumentId, accountPrivacy: privacy,
      recordsAvailable: available, recordsReceived: available ? source.length : null, recordsReturned: records.length,
      displayLimitExcluded: available ? source.length - records.length : null,
      providerLimitReached: available ? source.length === ASTER_PUBLIC_MAX_RECEIVED : null, records,
      coverage: 'single-response-public-subset-unverified', sourceIdentity: 'request-snapshot-row-only',
      ownership: 'not-verified', sourceValidation: 'synthetic-only', taxImport: false, valuation: null,
    });
    if (new TextEncoder().encode(JSON.stringify(output)).byteLength > ASTER_PUBLIC_MAX_BYTES) throw limitError();
    return output;
  } catch (error) { throw error instanceof AsterPublicReadError ? error : invalid(); }
  finally { clearTimeout(timer); }
}

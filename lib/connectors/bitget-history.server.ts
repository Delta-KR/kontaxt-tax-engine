import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { checkRateLimit, getBitgetHistoryRateLimit, getExchangeRequestRateLimit } from '@/lib/rate-limit';
import { BITGET_HISTORY_MAX_RECORDS, BITGET_HISTORY_PAGE_SIZE, BITGET_HISTORY_MAX_RESULT_BYTES, BITGET_HISTORY_SOURCE_VERSION, bitgetHistoryTimeRange,
  parseBitgetHistoryPage, type BitgetHistoryRequest, type BitgetHistoryResult,
  type BitgetHistoryRecord, type BitgetHistoryMarketEvidence, type BitgetHistoryStopReason } from './bitget-history';

// Account/fill contracts checked 2026-09-09; public instruments 2026-09-28.
// No actual-account validation.
// https://www.bitget.com/docs/catalog/account/account-settings
// https://www.bitget.com/docs/catalog/trading/order-management
// https://www.bitget.com/docs/uta/quick-start
// https://www.bitget.com/docs/catalog/market-market-data/market-instruments
const ORIGIN = 'https://api.bitget.com';
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_REQUESTS = 15; // Four account checks, ten fill pages, one public market read.
const DEADLINE_MS = 40_000;
type ReadPath = '/api/v3/account/info' | '/api/v3/account/settings' | '/api/v3/trade/fills' | '/api/v3/market/instruments';
const PATHS = new Set<ReadPath>(['/api/v3/account/info', '/api/v3/account/settings', '/api/v3/trade/fills', '/api/v3/market/instruments']);
const errors = {
  permission: 'UTA 관리·거래 조회만 허용한 읽기 전용 키가 필요해요. 다른 권한을 끄고 다시 조회해 주세요.',
  account: '조회 중 계정이나 권한이 바뀌었어요. 이전 조회 결과는 그대로 있어요. 계정 설정을 확인해 주세요.',
  mode: '현재 UTA 통합 모드의 계정만 조회할 수 있어요. 계정 전환 중에는 조회할 수 없어요.',
  credentials: 'API 키·시크릿·패스프레이즈와 IP 허용 설정을 확인해 주세요.',
  limit: '조회 요청 한도에 도달했어요. 자동으로 다시 요청하지 않아요. 대기한 뒤 직접 조회해 주세요.',
  restricted: '현재 서버에서 Bitget API에 접근할 수 없어요. 이전 조회 결과는 그대로 있어요.',
  invalid: 'Bitget 응답 형식을 확인하지 못했어요. 이전 조회 결과는 그대로 있어요.',
  conflict: '같은 체결 ID의 응답 내용이 달라 조회를 중단했어요. 이전 조회 결과는 그대로 있어요.',
  size: '조회 응답이 처리할 수 있는 크기를 넘었어요. 기간을 좁혀 다시 조회해 주세요.',
  timeout: '조회 시간이 길어져 중단했어요. 이전 조회 결과는 그대로 있어요. 기간을 좁혀 다시 조회해 주세요.',
  unavailable: '현물 원자료를 조회하지 못했어요. 이전 조회 결과는 그대로 있어요. 잠시 후 다시 시도해 주세요.',
} as const;
export class BitgetHistoryReadError extends Error {
  constructor(readonly code: keyof typeof errors, readonly retryAt?: number) {
    super(errors[code]); this.name = 'BitgetHistoryReadError';
  }
}
const uid = z.string().regex(/^\d{1,64}$/);
const accountSchema = z.object({ userId: uid, parentId: z.union([uid, z.literal('')]),
  permType: z.literal('read-only'), permissions: z.array(z.enum(['uta_mgt', 'uta_trade'])).length(2),
}).refine((value) => new Set(value.permissions).size === 2);
const settingsSchema = z.object({ uid, accountMode: z.literal('unified'),
  accountLevel: z.enum(['basic', 'advanced', 'isolated', 'delta']),
});
type ReadInput = BitgetHistoryRequest & { startTime: number; endTime: number };

function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new BitgetHistoryReadError('timeout'));
    if (signal.aborted) { void promise.catch(() => undefined); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
class ExactNumber {
  constructor(readonly source: string) {}
}
function exactJson(body: string): unknown {
  // Reject duplicate keys before JSON.parse could silently overwrite evidence.
  const stack: (Set<string> | null)[] = [];
  for (const token of body.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === '{') stack.push(new Set());
    else if (value === '[') stack.push(null);
    else if (value === '}' || value === ']') stack.pop();
    else if (/^\s*:/.test(body.slice(token.index! + value.length))) {
      const keys = stack.at(-1), key = JSON.parse(value) as string;
      if (!keys || keys.has(key)) throw new BitgetHistoryReadError('invalid');
      keys.add(key);
    }
    if (stack.length > 32) throw new BitgetHistoryReadError('invalid');
  }
  let tokens = 0;
  return JSON.parse(body, (key: string, value: unknown, context?: { source?: string }) => {
    if (++tokens > 200_000 || ['__proto__', 'constructor', 'prototype'].includes(key))
      throw new BitgetHistoryReadError('invalid');
    if (typeof value !== 'number') return value;
    // The source token is captured before any rounded Number can enter the
    // selected projection. Runtimes without source context fail closed.
    if (!context?.source || context.source.length > 256) throw new BitgetHistoryReadError('invalid');
    return new ExactNumber(context.source);
  });
}
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof ExactNumber);
}
const sensitiveKey = /^(?:.*[_-])?(?:api[_-]?key|secret|secret[_-]?key|password|passphrase|signature|authorization|cookie|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|access[_-]?key)$/i;
function sourceRow(value: unknown, credentials: readonly string[]) {
  if (!isObject(value)) throw new BitgetHistoryReadError('invalid');
  let nodes = 0;
  const jsonNumberPaths: string[] = [];
  const containsCredential = (text: string) => credentials.some(secret => secret.length > 0 && text.includes(secret));
  const walk = (item: unknown, pointer: string, depth: number): unknown => {
    if (++nodes > 4096 || depth > 12) throw new BitgetHistoryReadError('size');
    if (item instanceof ExactNumber) {
      if (containsCredential(item.source)) throw new BitgetHistoryReadError('invalid');
      jsonNumberPaths.push(pointer); return item.source;
    }
    if (typeof item === 'string') {
      if (containsCredential(item)) throw new BitgetHistoryReadError('invalid');
      return item;
    }
    if (Array.isArray(item)) return item.map((child, index) => walk(child, `${pointer}/${index}`, depth + 1));
    if (isObject(item)) {
      const result: Record<string, unknown> = Object.create(null);
      for (const [key, child] of Object.entries(item)) {
        if (key.length > 128 || sensitiveKey.test(key) || containsCredential(key)) throw new BitgetHistoryReadError('invalid');
        result[key] = walk(child, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1);
      }
      return result;
    }
    if (item === null || typeof item === 'boolean') return item;
    throw new BitgetHistoryReadError('invalid');
  };
  const projection = walk(value, '', 0), rawJson = JSON.stringify(projection);
  if (Buffer.byteLength(rawJson, 'utf8') > 65_536 || jsonNumberPaths.length > 2048) throw new BitgetHistoryReadError('size');
  return { projection, rawJson, jsonNumberPaths };
}
function credentialEcho(value: unknown, credentials: readonly string[]): boolean {
  if (typeof value === 'string') return credentials.some((secret) => value.includes(secret));
  if (Array.isArray(value)) return value.some((item) => credentialEcho(item, credentials));
  return !!value && typeof value === 'object' && Object.values(value).some((item) => credentialEcho(item, credentials));
}

/** Only GET history and account validation. No orders, balances, borrowing,
 * calculations or persistence. Any failed account/transport check discards all. */
export async function readBitgetHistoryRaw(input: ReadInput): Promise<BitgetHistoryResult> {
  const range = bitgetHistoryTimeRange({ startDate: input.startDate, endDate: input.endDate });
  if (!range || input.startTime !== range.startTime || input.endTime !== range.endTime) throw new BitgetHistoryReadError('invalid');
  const requestedAt = new Date().toISOString();
  const operation = AbortSignal.timeout(DEADLINE_MS);
  let requests = 0; let totalBytes = 0;
  async function get(path: ReadPath, params: Record<string, string> = {}): Promise<unknown> {
    if (!PATHS.has(path) || ++requests > MAX_REQUESTS) throw new BitgetHistoryReadError('invalid');
    try {
      const budget = await bounded(checkRateLimit('exchange:bitget:requests', getExchangeRequestRateLimit()), operation);
      if (!budget.ok) throw new BitgetHistoryReadError('limit', budget.reset);
      const signal = AbortSignal.any([operation, AbortSignal.timeout(8000)]);
      const query = new URLSearchParams(Object.entries(params).sort(([a], [b]) => a.localeCompare(b))).toString();
      const suffix = query ? `?${query}` : '';
      const timestamp = String(Date.now());
      const headers: Record<string, string> = path === '/api/v3/market/instruments'
        ? { 'Content-Type': 'application/json', locale: 'en-US' }
        : { 'ACCESS-KEY': input.apiKey, 'ACCESS-SIGN': createHmac('sha256', input.apiSecret).update(`${timestamp}GET${path}${suffix}`).digest('base64'),
          'ACCESS-TIMESTAMP': timestamp, 'ACCESS-PASSPHRASE': input.passphrase, 'Content-Type': 'application/json', locale: 'en-US' };
      const response = await bounded(fetch(`${ORIGIN}${path}${suffix}`, {
        method: 'GET', cache: 'no-store', redirect: 'error', signal,
        headers,
      }), signal);
      try {
        if (response.status === 429 || response.status === 418) {
          const retry = response.headers.get('retry-after');
          const seconds = retry !== null && /^\d{1,6}$/.test(retry) ? Number(retry) : null;
          throw new BitgetHistoryReadError('limit', seconds === null ? undefined : Date.now() + Math.max(1, seconds) * 1000);
        }
        if ([403, 451].includes(response.status)) throw new BitgetHistoryReadError('restricted');
        if (response.status === 401) throw new BitgetHistoryReadError('credentials');
        if (!response.ok) throw new BitgetHistoryReadError('unavailable');
        const remaining = response.headers.get('x-mbx-used-remain-limit');
        if (remaining !== null && !/^\d{1,10}$/.test(remaining)) throw new BitgetHistoryReadError('invalid');
        if (remaining !== null && Number(remaining) === 0) throw new BitgetHistoryReadError('limit');
        const length = response.headers.get('content-length');
        if (length !== null && !/^\d{1,12}$/.test(length)) throw new BitgetHistoryReadError('invalid');
        if (length !== null && Number(length) > MAX_BYTES) throw new BitgetHistoryReadError('size');
        const reader = response.body?.getReader();
        if (!reader) throw new BitgetHistoryReadError('invalid');
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let body = ''; let bytes = 0;
        try {
          while (true) {
            const part = await bounded(reader.read(), signal);
            if (part.done) break;
            bytes += part.value.byteLength; totalBytes += part.value.byteLength;
            if (bytes > MAX_BYTES || totalBytes > MAX_TOTAL_BYTES) throw new BitgetHistoryReadError('size');
            body += decoder.decode(part.value, { stream: true });
          }
          body += decoder.decode();
        } finally { void reader.cancel().catch(() => undefined); }
        let value: unknown;
        try { value = exactJson(body); } catch { throw new BitgetHistoryReadError('invalid'); }
        const envelope = z.object({ code: z.string(), data: z.unknown() }).safeParse(value);
        // No provider message/unknown fields are passed through or logged.
        if (!envelope.success) throw new BitgetHistoryReadError('invalid');
        if (envelope.data.code !== '00000') throw new BitgetHistoryReadError('unavailable');
        return envelope.data.data;
      } finally { if (!response.body?.locked) void response.body?.cancel().catch(() => undefined); }
    } catch (error) {
      if (error instanceof BitgetHistoryReadError) throw error;
      if (operation.aborted || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw new BitgetHistoryReadError('timeout');
      throw new BitgetHistoryReadError('unavailable');
    }
  }
  async function account() {
    const info = accountSchema.safeParse(await get('/api/v3/account/info'));
    if (!info.success) throw new BitgetHistoryReadError('permission');
    const settings = settingsSchema.safeParse(await get('/api/v3/account/settings'));
    if (!settings.success) throw new BitgetHistoryReadError('mode');
    if (info.data.userId !== settings.data.uid) throw new BitgetHistoryReadError('account');
    return { uid: info.data.userId, parentId: info.data.parentId, level: settings.data.accountLevel };
  }
  const before = await account();
  const accountId = createHash('sha256').update(`kontaxt:bitget:${input.ownerId}:${before.uid}`).digest('hex');
  const uidBudget = createHash('sha256').update(`kontaxt:bitget-history-budget:${before.uid}`).digest('hex');
  const admission = await bounded(checkRateLimit(uidBudget, getBitgetHistoryRateLimit()), operation);
  if (!admission.ok) throw new BitgetHistoryReadError('limit', admission.reset);
  let pagesRead = 0; let totalRows = 0; let resultBytes = 0; let cursor: string | null = null;
  let stopReason: BitgetHistoryStopReason = 'limit-reached';
  const cursors = new Set<string>();
  const records = new Map<string, BitgetHistoryRecord>();
  while (totalRows < BITGET_HISTORY_MAX_RECORDS && pagesRead < 10) {
    const native = await get('/api/v3/trade/fills', {
      category: 'SPOT', startTime: String(range.startTime), endTime: String(range.endTime), limit: String(BITGET_HISTORY_PAGE_SIZE),
      ...(cursor === null ? {} : { cursor }),
    });
    if (!isObject(native) || !Array.isArray(native.list) || native.list.length > BITGET_HISTORY_PAGE_SIZE)
      throw new BitgetHistoryReadError('invalid');
    const sources = native.list.map(row => sourceRow(row, [input.apiKey, input.apiSecret, input.passphrase]));
    // Only row numeric tokens become text. The original cursor contract stays
    // string-only, and account IDs still pass their original schemas.
    const page = parseBitgetHistoryPage({ list: sources.map(row => row.projection), cursor: native.cursor }, accountId);
    if (!page) throw new BitgetHistoryReadError('invalid');
    pagesRead++; totalRows += page.records.length;
    for (const [index, selected] of page.records.entries()) {
      const row: BitgetHistoryRecord = { ...selected, rawJson: sources[index].rawJson, jsonNumberPaths: sources[index].jsonNumberPaths };
      const existing = records.get(row.execId);
      if (existing && JSON.stringify(existing) !== JSON.stringify(row)) throw new BitgetHistoryReadError('conflict');
      if (!existing) {
        resultBytes += Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
        if (resultBytes > BITGET_HISTORY_MAX_RESULT_BYTES) throw new BitgetHistoryReadError('size');
      }
      records.set(row.execId, row);
    }
    if (page.records.length === 0) { stopReason = 'empty-page'; break; }
    if (totalRows >= BITGET_HISTORY_MAX_RECORDS || pagesRead >= 10) { stopReason = 'limit-reached'; break; }
    if (page.cursor === null) { stopReason = 'cursor-unverified'; break; }
    if (cursors.has(page.cursor)) { stopReason = 'cursor-repeated'; break; }
    // Best-practice docs require movement toward smaller IDs. An increasing
    // cursor is not forwarded. Do not invent a cursor from a record field.
    if (cursor !== null && BigInt(page.cursor) >= BigInt(cursor)) { stopReason = 'cursor-unverified'; break; }
    cursors.add(page.cursor); cursor = page.cursor;
  }
  let marketEvidenceStatus: 'available' | 'unavailable' = 'unavailable';
  let marketEvidence: BitgetHistoryMarketEvidence[] = [];
  try {
    const symbols = new Set([...records.values()].map(row => row.symbol));
    if (symbols.has(null) || symbols.has('')) throw new BitgetHistoryReadError('invalid');
    if (symbols.size > 0) {
      // Public product identity is separate evidence. Never sign this request or
      // infer a base/quote split from a symbol suffix. Closed markets are valid
      // historical evidence; present trading status is deliberately not gated.
      const native = await get('/api/v3/market/instruments', { category: 'SPOT' });
      if (!Array.isArray(native) || native.length > 5000) throw new BitgetHistoryReadError('invalid');
      const selected = native.filter(row => isObject(row) && typeof row.symbol === 'string' && symbols.has(row.symbol));
      if (selected.length !== symbols.size) throw new BitgetHistoryReadError('invalid');
      const found = new Set<string>();
      const schema = z.object({ symbol: z.string().min(1).max(256), category: z.literal('SPOT'),
        baseCoin: z.string().min(1).max(256), quoteCoin: z.string().min(1).max(256),
        symbolType: z.string().min(1).max(256), isReality: z.string().min(1).max(256), isRwa: z.string().max(256).optional() });
      for (const row of selected) {
        const captured = sourceRow(row, [input.apiKey, input.apiSecret, input.passphrase]);
        const parsed = schema.safeParse(captured.projection);
        if (!parsed.success || found.has(parsed.data.symbol)) throw new BitgetHistoryReadError('invalid');
        found.add(parsed.data.symbol); marketEvidence.push({ ...parsed.data, rawJson: captured.rawJson, jsonNumberPaths: captured.jsonNumberPaths });
      }
      if (resultBytes + Buffer.byteLength(JSON.stringify(marketEvidence), 'utf8') + 8192 > BITGET_HISTORY_MAX_RESULT_BYTES)
        throw new BitgetHistoryReadError('size');
    }
    marketEvidenceStatus = 'available';
  } catch {
    // A product lookup outage must not erase valid fill evidence. The original
    // final account/permission check still runs under the same overall deadline.
    marketEvidence = [];
  }
  const after = await account();
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new BitgetHistoryReadError('account');
  const result: BitgetHistoryResult = {
    ownerId: input.ownerId, accountId, scope: { startDate: input.startDate, endDate: input.endDate }, requestedRange: range,
    requestedAt, fetchedAt: new Date().toISOString(), source: 'Bitget UTA SPOT',
    sourceVersion: BITGET_HISTORY_SOURCE_VERSION, numberEncoding: 'source-number-text-with-json-pointers',
    marketEvidenceStatus, marketEvidence,
    status: stopReason === 'empty-page' ? 'pages-returned' : 'partial', coverageBasis: 'unverified', stopReason,
    pagesRead, records: [...records.values()], connectorValidation: 'synthetic-only',
  };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > BITGET_HISTORY_MAX_RESULT_BYTES) throw new BitgetHistoryReadError('size');
  if (credentialEcho(result, [input.apiKey, input.apiSecret, input.passphrase])) throw new BitgetHistoryReadError('invalid');
  return result;
}

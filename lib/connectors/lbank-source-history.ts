import { z } from 'zod';

export const LBANK_SOURCE_VERSION = '2026-09-29.1';
export const LBANK_SOURCE_PROVIDER = {
  id: 'lbank', name: 'LBank', adapterId: 'native:lbank', origin: 'https://api.lbank.info',
  marketsPath: '/v2/accuracy.do', historyPath: '/v2/supplement/transaction_history.do',
  documentation: 'https://www.lbank.com/docs/index.html#historical-transaction-details',
} as const;
export const LBANK_SOURCE_LIMITS = { maxRecords: 100, maxRequests: 2, maxDays: 2,
  maxDurationMs: 30_000, maxResponseBytes: 3 * 1024 * 1024, maxResultBytes: 2_000_000 } as const;
export const LBANK_SOURCE_NOTICE = 'LBank 거래쌍 하나의 체결 원자료를 최대 2일·첫 페이지 100건까지 조회해요. 원문 시각의 의미와 수수료 통화는 미확인이며 세금 장부에는 반영하지 않아요.';
export const LBANK_SOURCE_ID = /^[A-Za-z0-9_-]{1,256}$/;
export const LBANK_SENSITIVE_FIELD = /^(?:.*[_-])?(?:api[_-]?key|secret|secret[_-]?key|password|passphrase|sign|signature|authorization|cookie|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|access[_-]?key)$/i;
const nativeId = z.string().regex(LBANK_SOURCE_ID);
const asset = z.string().regex(/^[A-Z0-9]{1,30}$/);
const symbol = z.string().regex(/^[A-Z0-9]{1,30}\/[A-Z0-9]{1,30}$/).refine(value => value.split('/')[0] !== value.split('/')[1]);
const nativeMarket = z.string().regex(/^[a-z0-9]{1,30}_[a-z0-9]{1,30}$/);
const credential = z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const ms = Date.parse(`${value}T00:00:00Z`); return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
});
const decimalPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/;
const decimal = z.string().max(256).regex(decimalPattern).nullable();
const numberText = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const nativeTime = z.string().regex(/^(?:0|[1-9]\d{0,19})$/).nullable();
const day = 86_400_000;
export const lbankSourceHistoryRequestSchema = z.object({
  ownerId: z.string().guid(), exchangeSlug: z.literal('lbank'), symbol, startDate: date, endDate: date,
  credentials: z.object({ apiKey: credential, secret: credential }).strict(), readOnlyConfirmation: z.literal(true),
}).strict().superRefine((q, ctx) => {
  if (Object.values(q.credentials).some(value => [q.symbol, q.startDate, q.endDate, q.ownerId].some(scope => scope.includes(value))))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Scope contains credentials' });
});
export type LbankSourceHistoryRequest = z.infer<typeof lbankSourceHistoryRequestSchema>;
/** Request parameter table: UTC+8 datetime, at most two days. It does not
 * establish the semantics of returned `time` (EN trade time / CN update time).
 * https://www.lbank.com/docs/index.html#historical-transaction-details (2026-09-29) */
export function lbankSourceHistoryTimeRange(q: Pick<LbankSourceHistoryRequest, 'startDate' | 'endDate'>, now: number) {
  if (!date.safeParse(q.startDate).success || !date.safeParse(q.endDate).success || !Number.isSafeInteger(now)) throw new Error('Invalid LBank range');
  const startMs = Date.parse(`${q.startDate}T00:00:00+09:00`), endMs = Date.parse(`${q.endDate}T00:00:00+09:00`) + day - 1;
  if (startMs < Date.UTC(2009, 0, 1) || startMs > endMs || endMs - startMs + 1 > 2 * day || endMs >= Math.floor((now + 9 * 3_600_000) / day) * day - 9 * 3_600_000) throw new Error('Invalid LBank range');
  const local = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
  return { startMs, endMs, startTime: local(startMs), endTime: local(endMs) };
}
export function lbankSourceDecimal(value: unknown): string | null { return typeof value === 'string' && value.length <= 256 && decimalPattern.test(value) ? value : null; }
export function lbankSourceKnownFieldsValid(raw: Record<string, unknown>): boolean {
  return ['qty', 'quoteQty', 'price', 'commission'].every(key => raw[key] === undefined || raw[key] === null || lbankSourceDecimal(raw[key]) !== null) &&
    ['isBuyer', 'isMaker'].every(key => raw[key] === undefined || raw[key] === null || typeof raw[key] === 'boolean') &&
    (raw.time === undefined || nativeTime.safeParse(raw.time).success) &&
    (raw.orderId === undefined || raw.orderId === null || nativeId.safeParse(raw.orderId).success);
}
export function lbankSourceObject(rawJson: string, paths: string[]): Record<string, unknown> | null {
  try {
    if (new TextEncoder().encode(rawJson).byteLength > 65_536 || paths.length > 2048 || new Set(paths).size !== paths.length) return null;
    const raw: unknown = JSON.parse(rawJson);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || JSON.stringify(raw) !== rawJson) return null;
    let nodes = 0;
    const safe = (v: unknown, depth: number): boolean => {
      if (++nodes > 4096 || depth > 12) return false;
      if (v === null || typeof v === 'boolean') return true;
      if (typeof v === 'string') return v.length <= 16_384;
      if (Array.isArray(v)) return v.every(item => safe(item, depth + 1));
      return !!v && typeof v === 'object' && Object.entries(v).every(([key, item]) => key.length <= 128 && !['__proto__', 'constructor', 'prototype'].includes(key) && !LBANK_SENSITIVE_FIELD.test(key) && safe(item, depth + 1));
    };
    if (!safe(raw, 0)) return null;
    for (const path of paths) {
      if (!/^\/(?:[^~]|~[01])*$/.test(path)) return null;
      let value: unknown = raw;
      for (const part of path.slice(1).split('/')) {
        const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
        if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return null;
        value = (value as Record<string, unknown>)[key];
      }
      if (typeof value !== 'string' || value.length > 256 || !numberText.test(value)) return null;
    }
    return raw as Record<string, unknown>;
  } catch { return null; }
}
export const lbankSourceHistoryScopeSchema = z.object({
  exchangeSlug: z.literal('lbank'), symbol, nativeMarket, base: asset, quote: asset, startDate: date, endDate: date,
  startTime: z.string(), endTime: z.string(), requestTimezone: z.literal('UTC+08:00'), limit: z.literal(100),
}).strict();
export const lbankSourceHistoryRecordSchema = z.object({
  row: z.number().int().min(0).max(99), sourceId: z.string().max(450), sourcePointer: z.string().regex(/^\/data\/(?:[0-9]|[1-9][0-9])$/),
  sourceUnit: z.literal('execution'), tradeId: nativeId, orderId: nativeId.nullable(), symbol,
  sourceTimeRaw: nativeTime, timestamp: z.null(), side: z.enum(['buy', 'sell']).nullable(), isBuyerRaw: z.boolean().nullable(), isMakerRaw: z.boolean().nullable(),
  amount: decimal, quoteAmount: decimal, price: decimal, fee: decimal, feeCurrency: z.null(),
  rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048), missingFields: z.array(z.string().max(64)).max(10),
}).strict();
export type LbankSourceHistoryRecord = z.infer<typeof lbankSourceHistoryRecordSchema>;
export const lbankSourceHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), adapterVersion: z.literal(LBANK_SOURCE_VERSION), adapterId: z.literal('native:lbank'),
  ownerId: z.string().guid(), exchangeSlug: z.literal('lbank'), credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  scope: lbankSourceHistoryScopeSchema, requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  market: z.object({ symbol: nativeMarket, base: asset, quote: asset, rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048) }).strict(),
  source: z.object({ endpoint: z.literal(`${LBANK_SOURCE_PROVIDER.origin}${LBANK_SOURCE_PROVIDER.historyPath}`), method: z.literal('POST'), documentation: z.literal(LBANK_SOURCE_PROVIDER.documentation),
    accountOwnership: z.literal('api-key-authenticated-not-independently-verified'), signatureBasis: z.literal('lbank-v2-upper-md5-hmac-sha256') }).strict(),
  status: z.literal('single-page'), sourceUnit: z.literal('execution'), coverage: z.literal('incomplete'),
  dateFilter: z.literal('provider-requested-local-unverified'), retention: z.literal('not-established'),
  timeBasis: z.literal('native-time-semantics-unverified'), permissionVerification: z.literal('not-verified'),
  connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  providerHasMore: z.null(), pageLimitReached: z.boolean(), recordsReceived: z.number().int().min(0).max(100), requestsMade: z.literal(2),
  providerBytes: z.number().int().min(0).max(LBANK_SOURCE_LIMITS.maxResponseBytes * 2),
  durationMs: z.number().int().min(0).max(LBANK_SOURCE_LIMITS.maxDurationMs), numberEncoding: z.literal('source-number-text-with-json-pointers'),
  records: z.array(lbankSourceHistoryRecordSchema).max(100),
}).strict().superRefine((r, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent LBank source page' });
  let range; try { range = lbankSourceHistoryTimeRange(r.scope, Date.parse(r.requestedAt)); } catch { bad(); return; }
  const { scope, market } = r, rawMarket = lbankSourceObject(market.rawJson, market.jsonNumberPaths);
  if (!rawMarket || rawMarket.symbol !== scope.nativeMarket || scope.nativeMarket !== `${scope.base.toLowerCase()}_${scope.quote.toLowerCase()}` ||
      market.symbol !== scope.nativeMarket || market.base !== scope.base || market.quote !== scope.quote || scope.symbol !== `${scope.base}/${scope.quote}` ||
      scope.startTime !== range.startTime || scope.endTime !== range.endTime ||
      r.durationMs !== Date.parse(r.fetchedAt) - Date.parse(r.requestedAt) || r.recordsReceived !== r.records.length || r.pageLimitReached !== (r.records.length === 100) ||
      new Set(r.records.map(row => row.tradeId)).size !== r.records.length || new TextEncoder().encode(JSON.stringify(r)).byteLength > LBANK_SOURCE_LIMITS.maxResultBytes) bad();
  const fields = ['id', 'orderId', 'symbol', 'time', 'qty', 'quoteQty', 'price', 'commission', 'isBuyer', 'isMaker'];
  r.records.forEach((row, index) => {
    const raw = lbankSourceObject(row.rawJson, row.jsonNumberPaths);
    if (!raw || !lbankSourceKnownFieldsValid(raw) || raw.id !== row.tradeId || raw.symbol !== scope.nativeMarket || (raw.time ?? null) !== row.sourceTimeRaw ||
        (raw.orderId ?? null) !== row.orderId || (raw.isBuyer ?? null) !== row.isBuyerRaw || (raw.isMaker ?? null) !== row.isMakerRaw ||
        row.side !== (typeof raw.isBuyer === 'boolean' ? raw.isBuyer ? 'buy' : 'sell' : null) ||
        row.amount !== lbankSourceDecimal(raw.qty) || row.quoteAmount !== lbankSourceDecimal(raw.quoteQty) || row.price !== lbankSourceDecimal(raw.price) || row.fee !== lbankSourceDecimal(raw.commission) ||
        JSON.stringify(row.missingFields) !== JSON.stringify(fields.filter(field => !Object.hasOwn(raw, field))) ||
        row.row !== index || row.sourcePointer !== `/data/${index}` || row.symbol !== scope.symbol || row.sourceId !== `lbank:${r.credentialFingerprint}:${scope.nativeMarket}:execution:${row.tradeId}`) bad();
  });
});
export type LbankSourceHistoryResult = z.infer<typeof lbankSourceHistoryResultSchema>;
export type LbankSourceHistoryActionResult = { ok: true; result: LbankSourceHistoryResult } | { ok: false; error: string };
export function lbankSourceHistoryMatchesRequest(result: LbankSourceHistoryResult, request: LbankSourceHistoryRequest): boolean {
  const q = lbankSourceHistoryRequestSchema.safeParse(request);
  return q.success && lbankSourceHistoryResultSchema.safeParse(result).success && result.ownerId === q.data.ownerId && result.scope.symbol === q.data.symbol && result.scope.startDate === q.data.startDate && result.scope.endDate === q.data.endDate;
}
export function lbankSourceHistoryJson(result: LbankSourceHistoryResult): string { return JSON.stringify(lbankSourceHistoryResultSchema.parse(result), null, 2); }
export function lbankSourceHistoryCsv(input: LbankSourceHistoryResult): string {
  const r = lbankSourceHistoryResultSchema.parse(input);
  const rows: unknown[][] = [['exchange', r.exchangeSlug], ['owner_id', r.ownerId], ['scope', JSON.stringify(r.scope)], ['market', JSON.stringify(r.market)],
    ['requested_at', r.requestedAt], ['fetched_at', r.fetchedAt], ['coverage', r.coverage], ['date_filter', r.dateFilter], ['time_basis', r.timeBasis],
    ['retention', r.retention], ['permission_verification', r.permissionVerification], ['economic_validation', r.economicValidation], ['tax_import', false],
    ['source_unit', r.sourceUnit], ['source', JSON.stringify(r.source)], ['provider_has_more', 'unknown'], ['page_limit_reached', r.pageLimitReached],
    ['credential_fingerprint', r.credentialFingerprint], ['fingerprint_notice', 'Credential scope only; not verified exchange account identity.'],
    ['number_encoding', r.numberEncoding], ['notice', LBANK_SOURCE_NOTICE], [],
    ['source_id', 'trade_id', 'order_id', 'symbol', 'is_buyer_raw', 'is_maker_raw', 'timestamp_raw', 'timestamp', 'side', 'amount', 'quote_amount', 'price', 'fee', 'fee_currency', 'raw_json', 'json_number_paths', 'missing_fields'],
    ...r.records.map(row => [row.sourceId, row.tradeId, row.orderId, row.symbol, row.isBuyerRaw, row.isMakerRaw, row.sourceTimeRaw, '', row.side, row.amount, row.quoteAmount, row.price, row.fee, '', row.rawJson, JSON.stringify(row.jsonNumberPaths), JSON.stringify(row.missingFields)])];
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^\s*[=+@\d.-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}

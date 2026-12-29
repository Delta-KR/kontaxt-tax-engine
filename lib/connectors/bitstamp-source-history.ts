import { z } from 'zod';

export const BITSTAMP_SOURCE_VERSION = '2026-09-29.1';
export const BITSTAMP_SOURCE_PROVIDER = {
  id: 'bitstamp', name: 'Bitstamp', adapterId: 'native:bitstamp', origin: 'https://www.bitstamp.net',
  marketsPath: '/api/v2/markets/', documentation: 'https://www.bitstamp.net/api/',
} as const;
export const BITSTAMP_SOURCE_LIMITS = { maxRecords: 100, maxRequests: 2, maxDays: 30,
  maxDurationMs: 30_000, maxResponseBytes: 3 * 1024 * 1024, maxResultBytes: 2_000_000 } as const;
export const BITSTAMP_SOURCE_NOTICE = 'Bitstamp 거래쌍 하나의 거래기록을 첫 페이지 최대 100건까지 조회해요. 원문 시각의 시간대·수수료 통화·금액의 수수료 포함 여부는 미확인이며 세금 장부에는 반영하지 않아요.';
export const BITSTAMP_SOURCE_ID = /^(?:0|[1-9]\d{0,255})$/;
export const BITSTAMP_SENSITIVE_FIELD = /^(?:.*[_-])?(?:api[_-]?key|secret|secret[_-]?key|password|passphrase|signature|authorization|cookie|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|access[_-]?key|x[_-]?auth)$/i;
const nativeId = z.string().regex(BITSTAMP_SOURCE_ID);
const asset = z.string().regex(/^[A-Z0-9]{1,30}$/);
const symbol = z.string().regex(/^[A-Z0-9]{1,30}\/[A-Z0-9]{1,30}$/).refine(value => value.split('/')[0] !== value.split('/')[1]);
const nativeMarket = z.string().regex(/^[a-z0-9-]{1,64}$/);
const credential = z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const ms = Date.parse(`${value}T00:00:00Z`); return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
});
const scalar = z.string().max(256).regex(/^[^\u0000-\u001f\u007f]*$/).nullable();
const decimalPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/;
const decimal = z.string().max(256).regex(decimalPattern).nullable();
const numberText = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const day = 86_400_000;
export const bitstampSourceHistoryRequestSchema = z.object({
  ownerId: z.string().guid(), exchangeSlug: z.literal('bitstamp'), symbol, startDate: date, endDate: date,
  credentials: z.object({ apiKey: credential, secret: credential }).strict(), readOnlyConfirmation: z.literal(true),
}).strict().superRefine((q, ctx) => {
  if (Object.values(q.credentials).some(value => [q.symbol, q.startDate, q.endDate, q.ownerId].some(scope => scope.includes(value))))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Scope contains credentials' });
});
export type BitstampSourceHistoryRequest = z.infer<typeof bitstampSourceHistoryRequestSchema>;
/** KST request bounds only; native datetime values are never assigned a timezone. */
export function bitstampSourceHistoryTimeRange(q: Pick<BitstampSourceHistoryRequest, 'startDate' | 'endDate'>, now: number) {
  if (!date.safeParse(q.startDate).success || !date.safeParse(q.endDate).success || !Number.isSafeInteger(now)) throw new Error('Invalid Bitstamp range');
  const startTime = Date.parse(`${q.startDate}T00:00:00+09:00`), endTime = Date.parse(`${q.endDate}T00:00:00+09:00`) + day - 1;
  if (startTime < Date.UTC(2009, 0, 1) || startTime > endTime || endTime - startTime + 1 > 30 * day || endTime >= Math.floor((now + 9 * 3_600_000) / day) * day - 9 * 3_600_000 || startTime <= now - 30 * day) throw new Error('Invalid Bitstamp range');
  return { startTime, endTime, sinceTimestamp: Math.floor(startTime / 1000), untilTimestamp: Math.floor(endTime / 1000) };
}
/** Calendar syntax validation is not conversion of a native local time into UTC. */
export function bitstampSourceDateTime(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.test(value)) return false;
  const datePart = value.slice(0, 10), hour = Number(value.slice(11, 13)), minute = Number(value.slice(14, 16)), second = Number(value.slice(17, 19));
  return date.safeParse(datePart).success && Number(datePart.slice(0, 4)) >= 2009 && hour < 24 && minute < 60 && second < 60;
}
export function bitstampSourceScalar(value: unknown): string | null { return scalar.safeParse(value).success && typeof value === 'string' ? value : null; }
export function bitstampSourceDecimal(value: unknown): string | null { return typeof value === 'string' && value.length <= 256 && decimalPattern.test(value) ? value : null; }
export function bitstampSourceKnownFieldsValid(raw: Record<string, unknown>, base: string, quote: string): boolean {
  const keys = [base.toLowerCase(), quote.toLowerCase(), `${base.toLowerCase()}_${quote.toLowerCase()}`, 'fee'];
  return keys.every(key => raw[key] === undefined || raw[key] === null || bitstampSourceDecimal(raw[key]) !== null) &&
    (raw.type === undefined || raw.type === null || bitstampSourceScalar(raw.type) !== null) &&
    (raw.self_trade === undefined || raw.self_trade === null || typeof raw.self_trade === 'boolean');
}
export function bitstampSourceObject(rawJson: string, paths: string[]): Record<string, unknown> | null {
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
      return !!v && typeof v === 'object' && Object.entries(v).every(([key, item]) => key.length <= 128 && !['__proto__', 'constructor', 'prototype'].includes(key) && !BITSTAMP_SENSITIVE_FIELD.test(key) && safe(item, depth + 1));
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
export const bitstampSourceHistoryScopeSchema = z.object({
  exchangeSlug: z.literal('bitstamp'), symbol, nativeMarket, base: asset, quote: asset, startDate: date, endDate: date,
  sinceTimestamp: z.number().int().safe(), untilTimestamp: z.number().int().safe(), offset: z.literal(0), limit: z.literal(100), sort: z.literal('desc'),
}).strict();
export const bitstampSourceHistoryRecordSchema = z.object({
  row: z.number().int().min(0).max(99), sourceId: z.string().max(450), sourcePointer: z.string().regex(/^\/(?:[0-9]|[1-9][0-9])$/),
  sourceUnit: z.literal('transaction'), transactionId: nativeId, orderId: nativeId.nullable(), symbol,
  typeRaw: scalar, selfTradeRaw: z.boolean().nullable(), sourceTimeRaw: z.string().refine(bitstampSourceDateTime), timestamp: z.null(), side: z.null(),
  baseAmount: decimal, quoteAmount: decimal, price: decimal, fee: decimal, feeCurrency: z.null(),
  rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048), missingFields: z.array(z.string().max(64)).max(8),
}).strict();
export type BitstampSourceHistoryRecord = z.infer<typeof bitstampSourceHistoryRecordSchema>;
export const bitstampSourceHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), adapterVersion: z.literal(BITSTAMP_SOURCE_VERSION), adapterId: z.literal('native:bitstamp'),
  ownerId: z.string().guid(), exchangeSlug: z.literal('bitstamp'), credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  scope: bitstampSourceHistoryScopeSchema, requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  market: z.object({ symbol: nativeMarket, base: asset, quote: asset, rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048) }).strict(),
  source: z.object({ endpoint: z.string().url(), method: z.literal('POST'), documentation: z.literal(BITSTAMP_SOURCE_PROVIDER.documentation),
    accountOwnership: z.literal('api-key-authenticated-not-independently-verified'), signatureBasis: z.literal('bitstamp-v2-hmac-sha256'),
    responseAuthentication: z.literal('hmac-sha256-verified') }).strict(),
  status: z.literal('single-page'), sourceUnit: z.literal('transaction'), coverage: z.literal('incomplete'),
  dateFilter: z.literal('provider-requested-local-unverified'), retention: z.literal('timestamp-filters-rolling-30-days'),
  timeBasis: z.literal('source-timezone-unverified'), permissionVerification: z.literal('not-verified'),
  connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  providerHasMore: z.null(), pageLimitReached: z.boolean(), recordsReceived: z.number().int().min(0).max(100), requestsMade: z.literal(2),
  providerBytes: z.number().int().min(0).max(BITSTAMP_SOURCE_LIMITS.maxResponseBytes * 2),
  durationMs: z.number().int().min(0).max(BITSTAMP_SOURCE_LIMITS.maxDurationMs), numberEncoding: z.literal('source-number-text-with-json-pointers'),
  records: z.array(bitstampSourceHistoryRecordSchema).max(100),
}).strict().superRefine((r, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Bitstamp source page' });
  let range; try { range = bitstampSourceHistoryTimeRange(r.scope, Date.parse(r.requestedAt)); } catch { bad(); return; }
  const { scope, market } = r, rawMarket = bitstampSourceObject(market.rawJson, market.jsonNumberPaths);
  if (!rawMarket || rawMarket.market_symbol !== scope.nativeMarket || rawMarket.market_type !== 'SPOT' || rawMarket.base_currency !== scope.base || rawMarket.counter_currency !== scope.quote || (rawMarket.name !== undefined && rawMarket.name !== scope.symbol) ||
      market.symbol !== scope.nativeMarket || market.base !== scope.base || market.quote !== scope.quote || scope.symbol !== `${scope.base}/${scope.quote}` ||
      scope.sinceTimestamp !== range.sinceTimestamp || scope.untilTimestamp !== range.untilTimestamp ||
      r.source.endpoint !== `${BITSTAMP_SOURCE_PROVIDER.origin}/api/v2/user_transactions/${scope.nativeMarket}/` ||
      r.durationMs !== Date.parse(r.fetchedAt) - Date.parse(r.requestedAt) || r.recordsReceived !== r.records.length || r.pageLimitReached !== (r.records.length === 100) ||
      new Set(r.records.map(row => row.transactionId)).size !== r.records.length || new TextEncoder().encode(JSON.stringify(r)).byteLength > BITSTAMP_SOURCE_LIMITS.maxResultBytes) bad();
  const baseKey = scope.base.toLowerCase(), quoteKey = scope.quote.toLowerCase(), priceKey = `${baseKey}_${quoteKey}`;
  const fields = ['id', 'datetime', 'type', baseKey, quoteKey, priceKey, 'fee', 'self_trade'];
  r.records.forEach((row, index) => {
    const raw = bitstampSourceObject(row.rawJson, row.jsonNumberPaths);
    if (!raw || !bitstampSourceKnownFieldsValid(raw, scope.base, scope.quote) || raw.id !== row.transactionId || raw.datetime !== row.sourceTimeRaw ||
        (raw.order_id ?? null) !== row.orderId || row.typeRaw !== bitstampSourceScalar(raw.type) || row.selfTradeRaw !== (typeof raw.self_trade === 'boolean' ? raw.self_trade : null) ||
        row.baseAmount !== bitstampSourceDecimal(raw[baseKey]) || row.quoteAmount !== bitstampSourceDecimal(raw[quoteKey]) || row.price !== bitstampSourceDecimal(raw[priceKey]) || row.fee !== bitstampSourceDecimal(raw.fee) ||
        JSON.stringify(row.missingFields) !== JSON.stringify(fields.filter(field => !Object.hasOwn(raw, field))) ||
        row.row !== index || row.sourcePointer !== `/${index}` || row.symbol !== scope.symbol || row.sourceId !== `bitstamp:${r.credentialFingerprint}:${scope.nativeMarket}:transaction:${row.transactionId}`) bad();
  });
});
export type BitstampSourceHistoryResult = z.infer<typeof bitstampSourceHistoryResultSchema>;
export type BitstampSourceHistoryActionResult = { ok: true; result: BitstampSourceHistoryResult } | { ok: false; error: string };
export function bitstampSourceHistoryMatchesRequest(result: BitstampSourceHistoryResult, request: BitstampSourceHistoryRequest): boolean {
  const q = bitstampSourceHistoryRequestSchema.safeParse(request);
  return q.success && bitstampSourceHistoryResultSchema.safeParse(result).success && result.ownerId === q.data.ownerId && result.scope.symbol === q.data.symbol && result.scope.startDate === q.data.startDate && result.scope.endDate === q.data.endDate;
}
export function bitstampSourceHistoryJson(result: BitstampSourceHistoryResult): string { return JSON.stringify(bitstampSourceHistoryResultSchema.parse(result), null, 2); }
export function bitstampSourceHistoryCsv(input: BitstampSourceHistoryResult): string {
  const r = bitstampSourceHistoryResultSchema.parse(input);
  const rows: unknown[][] = [['exchange', r.exchangeSlug], ['owner_id', r.ownerId], ['scope', JSON.stringify(r.scope)], ['market', JSON.stringify(r.market)],
    ['requested_at', r.requestedAt], ['fetched_at', r.fetchedAt], ['coverage', r.coverage], ['date_filter', r.dateFilter], ['time_basis', r.timeBasis],
    ['retention', r.retention], ['permission_verification', r.permissionVerification], ['economic_validation', r.economicValidation], ['tax_import', false],
    ['source_unit', r.sourceUnit], ['source', JSON.stringify(r.source)], ['provider_has_more', 'unknown'], ['page_limit_reached', r.pageLimitReached],
    ['credential_fingerprint', r.credentialFingerprint], ['fingerprint_notice', 'Credential scope only; not verified exchange account identity.'],
    ['number_encoding', r.numberEncoding], ['notice', BITSTAMP_SOURCE_NOTICE], [],
    ['source_id', 'transaction_id', 'order_id', 'symbol', 'type_raw', 'self_trade_raw', 'timestamp_raw', 'timestamp', 'base_amount', 'quote_amount', 'price', 'fee', 'fee_currency', 'raw_json', 'json_number_paths', 'missing_fields'],
    ...r.records.map(row => [row.sourceId, row.transactionId, row.orderId, row.symbol, row.typeRaw, row.selfTradeRaw, row.sourceTimeRaw, '', row.baseAmount, row.quoteAmount, row.price, row.fee, '', row.rawJson, JSON.stringify(row.jsonNumberPaths), JSON.stringify(row.missingFields)])];
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^\s*[=+@\d.-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}

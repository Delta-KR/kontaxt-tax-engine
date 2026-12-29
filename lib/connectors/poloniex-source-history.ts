import { z } from 'zod';

export const POLONIEX_SOURCE_VERSION = '2026-09-29.1';
export const POLONIEX_SOURCE_PROVIDER = {
  id: 'poloniex', name: 'Poloniex', adapterId: 'native:poloniex', origin: 'https://api.poloniex.com',
  marketsPath: '/markets', historyPath: '/trades', documentation: 'https://api-docs.poloniex.com/spot/api/private/trade',
} as const;
export const POLONIEX_SOURCE_LIMITS = { maxRecords: 100, maxRequests: 2, maxDays: 31, historyDays: 180,
  maxDurationMs: 30_000, maxResponseBytes: 3 * 1024 * 1024, maxResultBytes: 2_000_000 } as const;
export const POLONIEX_SOURCE_NOTICE = 'Poloniex 거래쌍 하나의 체결 원자료를 최근 180일 안에서 최대 31일·첫 페이지 100건까지 조회해요. 전체 이력이나 상품·수수료의 장부 반영 여부는 미확인이며 세금 장부에는 반영하지 않아요.';
export const POLONIEX_SOURCE_ID = /^[1-9]\d{0,255}$/;
export const POLONIEX_SENSITIVE_FIELD = /^(?:.*[_-])?(?:key|api[_-]?key|secret|secret[_-]?key|password|passphrase|sign|signature|authorization|cookie|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|access[_-]?key)$/i;
export const POLONIEX_SOURCE_FIELDS = ['id', 'orderId', 'pageId', 'symbol', 'createTime', 'side', 'type', 'matchRole', 'accountType', 'price', 'quantity', 'amount', 'feeAmount', 'feeCurrency', 'clientOrderId'] as const;
const nativeId = z.string().regex(POLONIEX_SOURCE_ID);
// The actual public catalog includes Unicode native names (e.g. 哈基米_USDT).
// These are source identifiers, not inferred product classifications.
const asset = z.string().regex(/^[\p{L}\p{N}]{1,30}$/u);
const symbol = z.string().regex(/^[\p{L}\p{N}]{1,30}\/[\p{L}\p{N}]{1,30}$/u).refine(value => value.split('/')[0] !== value.split('/')[1]);
const nativeMarket = z.string().regex(/^[\p{L}\p{N}]{1,30}_[\p{L}\p{N}]{1,30}$/u);
const credential = z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const ms = Date.parse(`${value}T00:00:00Z`); return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
});
const decimalPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/;
const decimal = z.string().max(256).regex(decimalPattern).nullable();
const numberText = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const label = z.string().min(1).max(128).refine(value => !/\p{C}/u.test(value));
const rawTime = z.string().regex(/^(?:0|[1-9]\d{0,15})$/).refine(value => Number.isSafeInteger(Number(value)) && Number(value) >= Date.UTC(2009, 0, 1)).nullable();
const timestamp = z.number().int().safe().min(Date.UTC(2009, 0, 1)).nullable();
const day = 86_400_000;
export const poloniexSourceHistoryRequestSchema = z.object({
  ownerId: z.string().guid(), exchangeSlug: z.literal('poloniex'), symbol, startDate: date, endDate: date,
  credentials: z.object({ apiKey: credential, secret: credential }).strict(), readOnlyConfirmation: z.literal(true),
}).strict().superRefine((q, ctx) => {
  if (Object.values(q.credentials).some(value => [q.symbol, q.startDate, q.endDate, q.ownerId].some(scope => scope.includes(value))))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Scope contains credentials' });
});
export type PoloniexSourceHistoryRequest = z.infer<typeof poloniexSourceHistoryRequestSchema>;
/** Application interval: 31 completed KST days. The provider separately archives
 * trades older than now - 180 days. Recheck before every HTTP dispatch.
 * https://api-docs.poloniex.com/changelog/spot#2024-03-20-trades-archived */
export function poloniexSourceHistoryEarliestStartDate(now = Date.now()): string {
  if (!Number.isSafeInteger(now) || now < Date.UTC(2009, 0, 1) || now > 9_999_999_999_999) throw new Error('Invalid Poloniex date');
  const firstMidnight = Math.ceil((now - 180 * day + 9 * 3_600_000) / day) * day;
  return new Date(firstMidnight).toISOString().slice(0, 10);
}
export function poloniexSourceHistoryTimeRange(q: Pick<PoloniexSourceHistoryRequest, 'startDate' | 'endDate'>, now: number) {
  if (!date.safeParse(q.startDate).success || !date.safeParse(q.endDate).success || !Number.isSafeInteger(now)) throw new Error('Invalid Poloniex range');
  const startTime = Date.parse(`${q.startDate}T00:00:00+09:00`), endTime = Date.parse(`${q.endDate}T00:00:00+09:00`) + day - 1;
  if (startTime < Date.UTC(2009, 0, 1) || startTime < now - 180 * day || startTime > endTime || endTime - startTime + 1 > 31 * day ||
      endTime >= Math.floor((now + 9 * 3_600_000) / day) * day - 9 * 3_600_000) throw new Error('Invalid Poloniex range');
  return { startTime, endTime };
}
export function poloniexSourceDecimal(value: unknown): string | null { return typeof value === 'string' && value.length <= 256 && decimalPattern.test(value) ? value : null; }
export function poloniexSourceTimestamp(value: unknown): number | null { return typeof value === 'string' && rawTime.safeParse(value).success ? Number(value) : null; }
export function poloniexSourceKnownFieldsValid(raw: Record<string, unknown>, numberPaths: readonly string[] = []): boolean {
  return !['side', 'type', 'matchRole', 'accountType', 'feeCurrency', 'clientOrderId'].some(key => numberPaths.includes(`/${key}`)) &&
    ['quantity', 'amount', 'price', 'feeAmount'].every(key => raw[key] === undefined || raw[key] === null || poloniexSourceDecimal(raw[key]) !== null) &&
    ['side', 'type', 'matchRole', 'accountType', 'feeCurrency'].every(key => raw[key] === undefined || raw[key] === null || label.safeParse(raw[key]).success) &&
    ['orderId', 'pageId'].every(key => raw[key] === undefined || raw[key] === null || nativeId.safeParse(raw[key]).success) &&
    (raw.createTime === undefined || rawTime.safeParse(raw.createTime).success) &&
    (raw.clientOrderId === undefined || raw.clientOrderId === null || (typeof raw.clientOrderId === 'string' && raw.clientOrderId.length <= 256 && !/\p{C}/u.test(raw.clientOrderId)));
}
export function poloniexSourceObject(rawJson: string, paths: string[]): Record<string, unknown> | null {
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
      return !!v && typeof v === 'object' && Object.entries(v).every(([key, item]) => key.length <= 128 && !['__proto__', 'constructor', 'prototype'].includes(key) && !POLONIEX_SENSITIVE_FIELD.test(key) && safe(item, depth + 1));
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
export const poloniexSourceHistoryScopeSchema = z.object({
  exchangeSlug: z.literal('poloniex'), symbol, nativeMarket, base: asset, quote: asset, startDate: date, endDate: date,
  startTime: z.number().int().safe(), endTime: z.number().int().safe(), requestTimeUnit: z.literal('epoch-milliseconds'), limit: z.literal(100),
}).strict();
export const poloniexSourceHistoryRecordSchema = z.object({
  row: z.number().int().min(0).max(99), sourceId: z.string().max(450), sourcePointer: z.string().regex(/^\/(?:[0-9]|[1-9][0-9])$/),
  sourceUnit: z.literal('execution'), tradeId: nativeId, orderId: nativeId.nullable(), pageId: nativeId.nullable(), symbol,
  sourceTimeRaw: rawTime, timestamp, sideRaw: label.nullable(), side: z.enum(['buy', 'sell']).nullable(),
  accountTypeRaw: label.nullable(), makerTakerRaw: label.nullable(),
  amount: decimal, quoteAmount: decimal, price: decimal, fee: decimal, feeCurrency: label.nullable(),
  rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048), missingFields: z.array(z.string().max(64)).max(POLONIEX_SOURCE_FIELDS.length),
}).strict();
export type PoloniexSourceHistoryRecord = z.infer<typeof poloniexSourceHistoryRecordSchema>;
export const poloniexSourceHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), adapterVersion: z.literal(POLONIEX_SOURCE_VERSION), adapterId: z.literal('native:poloniex'),
  ownerId: z.string().guid(), exchangeSlug: z.literal('poloniex'), credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  scope: poloniexSourceHistoryScopeSchema, requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  market: z.object({ symbol: nativeMarket, base: asset, quote: asset, rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048) }).strict(),
  source: z.object({ endpoint: z.literal(`${POLONIEX_SOURCE_PROVIDER.origin}${POLONIEX_SOURCE_PROVIDER.historyPath}`), method: z.literal('GET'), documentation: z.literal(POLONIEX_SOURCE_PROVIDER.documentation),
    accountOwnership: z.literal('api-key-authenticated-not-independently-verified'), signatureBasis: z.literal('poloniex-hmac-sha256-base64') }).strict(),
  status: z.literal('single-page'), sourceUnit: z.literal('execution'), coverage: z.literal('incomplete'),
  dateFilter: z.literal('provider-requested-full-page'), retention: z.literal('rolling-180-days'), timeBasis: z.literal('native-create-time'),
  permissionVerification: z.literal('not-verified'), connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  providerHasMore: z.null(), pageLimitReached: z.boolean(), recordsReceived: z.number().int().min(0).max(100), recordsOutsideRange: z.number().int().min(0).max(100), recordsUnknownTime: z.number().int().min(0).max(100), requestsMade: z.literal(2),
  providerBytes: z.number().int().min(0).max(POLONIEX_SOURCE_LIMITS.maxResponseBytes * 2),
  durationMs: z.number().int().min(0).max(POLONIEX_SOURCE_LIMITS.maxDurationMs), numberEncoding: z.literal('source-number-text-with-json-pointers'),
  records: z.array(poloniexSourceHistoryRecordSchema).max(100),
}).strict().superRefine((r, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Poloniex source page' });
  let range; try { range = poloniexSourceHistoryTimeRange(r.scope, Date.parse(r.requestedAt)); } catch { bad(); return; }
  const { scope, market } = r, rawMarket = poloniexSourceObject(market.rawJson, market.jsonNumberPaths);
  if (!rawMarket || ['/symbol', '/baseCurrencyName', '/quoteCurrencyName'].some(path => market.jsonNumberPaths.includes(path)) || rawMarket.symbol !== scope.nativeMarket || rawMarket.baseCurrencyName !== scope.base || rawMarket.quoteCurrencyName !== scope.quote ||
      scope.nativeMarket !== `${scope.base}_${scope.quote}` || market.symbol !== scope.nativeMarket || market.base !== scope.base || market.quote !== scope.quote ||
      scope.symbol !== `${scope.base}/${scope.quote}` || scope.startTime !== range.startTime || scope.endTime !== range.endTime ||
      r.durationMs !== Date.parse(r.fetchedAt) - Date.parse(r.requestedAt) || r.recordsReceived !== r.records.length || r.pageLimitReached !== (r.records.length === 100) ||
      r.recordsUnknownTime !== r.records.filter(row => row.timestamp === null).length ||
      r.recordsOutsideRange !== r.records.filter(row => row.timestamp !== null && (row.timestamp < range.startTime || row.timestamp > range.endTime)).length ||
      new Set(r.records.map(row => row.tradeId)).size !== r.records.length ||
      new Set(r.records.filter(row => row.pageId !== null).map(row => row.pageId)).size !== r.records.filter(row => row.pageId !== null).length ||
      new TextEncoder().encode(JSON.stringify(r)).byteLength > POLONIEX_SOURCE_LIMITS.maxResultBytes) bad();
  r.records.forEach((row, index) => {
    const raw = poloniexSourceObject(row.rawJson, row.jsonNumberPaths);
    if (!raw || !poloniexSourceKnownFieldsValid(raw, row.jsonNumberPaths) || raw.id !== row.tradeId || raw.symbol !== scope.nativeMarket ||
        (raw.createTime ?? null) !== row.sourceTimeRaw || row.timestamp !== poloniexSourceTimestamp(raw.createTime) || (row.timestamp !== null && row.timestamp > Date.parse(r.fetchedAt)) ||
        (raw.orderId ?? null) !== row.orderId || (raw.pageId ?? null) !== row.pageId || (raw.side ?? null) !== row.sideRaw ||
        (raw.accountType ?? null) !== row.accountTypeRaw || (raw.matchRole ?? null) !== row.makerTakerRaw ||
        row.side !== (raw.side === 'BUY' ? 'buy' : raw.side === 'SELL' ? 'sell' : null) ||
        row.amount !== poloniexSourceDecimal(raw.quantity) || row.quoteAmount !== poloniexSourceDecimal(raw.amount) || row.price !== poloniexSourceDecimal(raw.price) || row.fee !== poloniexSourceDecimal(raw.feeAmount) || row.feeCurrency !== (raw.feeCurrency ?? null) ||
        JSON.stringify(row.missingFields) !== JSON.stringify(POLONIEX_SOURCE_FIELDS.filter(field => !Object.hasOwn(raw, field))) ||
        row.row !== index || row.sourcePointer !== `/${index}` || row.symbol !== scope.symbol || row.sourceId !== `poloniex:${r.credentialFingerprint}:${scope.nativeMarket}:execution:${row.tradeId}`) bad();
  });
});
export type PoloniexSourceHistoryResult = z.infer<typeof poloniexSourceHistoryResultSchema>;
export type PoloniexSourceHistoryActionResult = { ok: true; result: PoloniexSourceHistoryResult } | { ok: false; error: string };
export function poloniexSourceHistoryMatchesRequest(result: PoloniexSourceHistoryResult, request: PoloniexSourceHistoryRequest): boolean {
  const q = poloniexSourceHistoryRequestSchema.safeParse(request);
  return q.success && poloniexSourceHistoryResultSchema.safeParse(result).success && result.ownerId === q.data.ownerId && result.scope.symbol === q.data.symbol && result.scope.startDate === q.data.startDate && result.scope.endDate === q.data.endDate;
}
export function poloniexSourceHistoryJson(result: PoloniexSourceHistoryResult): string { return JSON.stringify(poloniexSourceHistoryResultSchema.parse(result), null, 2); }
export function poloniexSourceHistoryCsv(input: PoloniexSourceHistoryResult): string {
  const r = poloniexSourceHistoryResultSchema.parse(input);
  const rows: unknown[][] = [['exchange', r.exchangeSlug], ['owner_id', r.ownerId], ['scope', JSON.stringify(r.scope)], ['market', JSON.stringify(r.market)],
    ['requested_at', r.requestedAt], ['fetched_at', r.fetchedAt], ['coverage', r.coverage], ['date_filter', r.dateFilter], ['time_basis', r.timeBasis],
    ['retention', r.retention], ['permission_verification', r.permissionVerification], ['economic_validation', r.economicValidation], ['tax_import', false],
    ['source_unit', r.sourceUnit], ['source', JSON.stringify(r.source)], ['provider_has_more', 'unknown'], ['page_limit_reached', r.pageLimitReached], ['records_outside_range', r.recordsOutsideRange], ['records_unknown_time', r.recordsUnknownTime],
    ['credential_fingerprint', r.credentialFingerprint], ['fingerprint_notice', 'Credential scope only; not verified exchange account identity.'],
    ['number_encoding', r.numberEncoding], ['notice', POLONIEX_SOURCE_NOTICE], [],
    ['source_id', 'trade_id', 'order_id', 'page_id', 'symbol', 'side_raw', 'account_type_raw', 'maker_taker_raw', 'timestamp_raw', 'timestamp', 'side', 'amount', 'quote_amount', 'price', 'fee', 'fee_currency', 'raw_json', 'json_number_paths', 'missing_fields'],
    ...r.records.map(row => [row.sourceId, row.tradeId, row.orderId, row.pageId, row.symbol, row.sideRaw, row.accountTypeRaw, row.makerTakerRaw, row.sourceTimeRaw, row.timestamp, row.side, row.amount, row.quoteAmount, row.price, row.fee, row.feeCurrency, row.rawJson, JSON.stringify(row.jsonNumberPaths), JSON.stringify(row.missingFields)])];
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^\s*[=+@\d.-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}

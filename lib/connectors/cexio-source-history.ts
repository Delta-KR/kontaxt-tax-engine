import { z } from 'zod';

export const CEXIO_SOURCE_VERSION = '2026-09-10.1';
export const CEXIO_SOURCE_PROVIDER = {
  id: 'cex-io', name: 'CEX.IO', adapterId: 'native:cex-io',
  origin: 'https://cex.io', pathPrefix: '/api/archived_orders/',
  documentation: ['https://cex.io/rest-api', 'https://docs.cex.io/'],
  credentials: ['apiKey', 'secret', 'userId'], sourceUnit: 'order',
} as const;
export const CEXIO_SOURCE_LIMITS = {
  maxRecords: 100, maxRequests: 1, maxDurationMs: 30_000,
  maxResponseBytes: 1_000_000, maxResultBytes: 2_000_000,
} as const;
export const CEXIO_SOURCE_NOTICE = 'CEX.IO 거래쌍 하나의 보관 주문을 최대 100건 가져와요. 진행 중인 주문과 전체 체결내역은 포함하지 않아요. 시간과 수수료 항목은 원문으로 구분하고 세금 계산에는 반영하지 않아요.';
export const CEXIO_SOURCE_FIELDS = [
  'id', 'orderId', 'user', 'type', 'status', 'symbol1', 'symbol2',
  'amount', 'price', 'remains', 'pending', 'symbol1Amount', 'symbol2Amount',
  'time', 'lastTxTime', 'lastTx', 'tradingFeeMaker', 'tradingFeeTaker',
] as const;
const currency = z.string().regex(/^[A-Z0-9]{1,20}$/);
const symbol = z.string().regex(/^[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}$/)
  .refine(value => { const [base, quote] = value.split('/'); return base !== quote; });
const apiUserId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const credential = z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/);
const scalar = z.string().max(256).regex(/^[^\u0000-\u001f\u007f]*$/).nullable();
const id = z.string().regex(/^\d{1,128}$/).nullable();
const decimal = z.string().max(256).regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/).nullable();
const jsonNumber = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const dynamicField = /^(?:(?:ta|tta|fa|tfa):[A-Z0-9]{1,20}|(?:a|f):[A-Z0-9]{1,20}:cds)$/;
export function isCexioSourceField(field: string): boolean {
  return (CEXIO_SOURCE_FIELDS as readonly string[]).includes(field) || dynamicField.test(field);
}
export function cexioSourceFeeCurrency(field: string): string | null {
  return /^(?:fa|tfa):[A-Z0-9]{1,20}$/.test(field) || /^f:[A-Z0-9]{1,20}:cds$/.test(field) ? field.split(':')[1] : null;
}
export const cexioSourceHistoryRequestSchema = z.object({
  ownerId: z.string().guid(), exchangeSlug: z.literal('cex-io'), symbol,
  credentials: z.object({ apiKey: credential, secret: credential, userId: apiUserId }).strict(),
  readOnlyConfirmation: z.literal(true),
}).strict().superRefine((request, ctx) => {
  if ([request.symbol, request.credentials.userId].some(value =>
    [request.credentials.apiKey, request.credentials.secret].some(secret => value.includes(secret)))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Account scope must not contain API credentials' });
  }
});
export type CexioSourceHistoryRequest = z.infer<typeof cexioSourceHistoryRequestSchema>;
export const cexioSourceHistoryScopeSchema = z.object({
  exchangeSlug: z.literal('cex-io'), symbol, apiUserId, limit: z.literal(100),
}).strict();
export type CexioSourceHistoryScope = z.infer<typeof cexioSourceHistoryScopeSchema>;
export const cexioSourceHistoryRecordSchema = z.object({
  row: z.number().int().min(0).max(99), sourceId: z.string().max(320), sourcePointer: z.string().regex(/^\/(?:[0-9]|[1-9][0-9])$/),
  sourceUnit: z.literal('order'), id, orderId: id, apiUserId: apiUserId.nullable(),
  symbol, baseSymbol: currency, quoteSymbol: currency,
  sideRaw: scalar, side: z.enum(['buy', 'sell']).nullable(), statusRaw: scalar,
  orderAmount: decimal, orderPrice: decimal, remainingAmount: decimal, pendingAmount: decimal,
  symbol1Amount: decimal, symbol2Amount: decimal,
  sourceAmountUnits: z.literal('unverified'), executedAmount: z.null(), executedCost: z.null(),
  sourceTimeRaw: scalar, lastTxTimeRaw: scalar, lastTransactionId: id,
  timeUnit: z.literal('unverified'), timestamp: z.null(),
  makerFeeRatePercent: decimal, takerFeeRatePercent: decimal,
  sourceFeeFields: z.array(z.object({ field: z.string().max(32), currency, amount: decimal }).strict()).max(64),
  fee: z.null(), feeCurrency: z.null(), normalization: z.literal('source-fields-unverified'),
  rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(64)).max(128),
  missingFields: z.array(z.enum(CEXIO_SOURCE_FIELDS)).max(CEXIO_SOURCE_FIELDS.length),
  omittedFieldCount: z.number().int().min(0).max(1000),
}).strict().superRefine((record, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent CEX.IO source record' });
  let raw: Record<string, string | null>;
  try { raw = JSON.parse(record.rawJson); } catch { bad(); return; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 128 ||
      Object.entries(raw).some(([field, value]) => !isCexioSourceField(field) || !scalar.safeParse(value).success ||
        (dynamicField.test(field) && !decimal.safeParse(value).success))) { bad(); return; }
  const projection = {
    id: record.id, orderId: record.orderId, user: record.apiUserId, symbol1: record.baseSymbol, symbol2: record.quoteSymbol,
    type: record.sideRaw, status: record.statusRaw, amount: record.orderAmount, price: record.orderPrice,
    remains: record.remainingAmount, pending: record.pendingAmount, symbol1Amount: record.symbol1Amount,
    symbol2Amount: record.symbol2Amount, time: record.sourceTimeRaw, lastTxTime: record.lastTxTimeRaw,
    lastTx: record.lastTransactionId, tradingFeeMaker: record.makerFeeRatePercent, tradingFeeTaker: record.takerFeeRatePercent,
  };
  if (Object.entries(projection).some(([field, value]) => value !== (raw[field] ?? null)) ||
      (!record.id && !record.orderId) || (record.id !== null && record.orderId !== null && record.id !== record.orderId) ||
      record.statusRaw === 'a' ||
      record.symbol !== `${record.baseSymbol}/${record.quoteSymbol}` || record.sourcePointer !== `/${record.row}` ||
      record.side !== (record.sideRaw === 'buy' || record.sideRaw === 'sell' ? record.sideRaw : null)) bad();
  const sourceFees = Object.entries(raw).flatMap(([field, amount]) => {
    const currency = cexioSourceFeeCurrency(field); return currency ? [{ field, currency, amount }] : [];
  });
  if (JSON.stringify(sourceFees) !== JSON.stringify(record.sourceFeeFields) ||
      JSON.stringify(record.missingFields) !== JSON.stringify(CEXIO_SOURCE_FIELDS.filter(field => !Object.hasOwn(raw, field))) ||
      new Set(record.jsonNumberPaths).size !== record.jsonNumberPaths.length ||
      record.jsonNumberPaths.some(path => !path.startsWith('/') || !Object.hasOwn(raw, path.slice(1)) ||
        typeof raw[path.slice(1)] !== 'string' || !jsonNumber.test(raw[path.slice(1)] as string))) bad();
});
export type CexioSourceHistoryRecord = z.infer<typeof cexioSourceHistoryRecordSchema>;
export const cexioSourceHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), adapterVersion: z.literal(CEXIO_SOURCE_VERSION), adapterId: z.literal('native:cex-io'),
  ownerId: z.string().guid(), exchangeSlug: z.literal('cex-io'), credentialFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  scope: cexioSourceHistoryScopeSchema, requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  source: z.object({
    endpoint: z.string(), method: z.literal('POST'), documentation: z.tuple([z.literal('https://cex.io/rest-api'), z.literal('https://docs.cex.io/')]),
    accountOwnership: z.literal('api-key-and-user-id-authenticated-not-independently-verified'),
    nonceCoordination: z.literal('single-process-only'), responseSymbolScope: z.literal('response-pair-validated'),
  }).strict(),
  status: z.literal('single-page'), sourceUnit: z.literal('order'), coverage: z.literal('incomplete'),
  archiveOnly: z.literal(true), activeOrdersIncluded: z.literal(false), dateFilter: z.literal('not-applied'),
  timeBasis: z.literal('source-order-times-unverified'), permissionVerification: z.literal('not-verified'),
  connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  retention: z.null(), providerHasMore: z.null(), pageLimitReached: z.boolean(), recordsReceived: z.number().int().min(0).max(100),
  requestsMade: z.literal(1), providerBytes: z.number().int().min(0).max(CEXIO_SOURCE_LIMITS.maxResponseBytes),
  durationMs: z.number().int().min(0).max(CEXIO_SOURCE_LIMITS.maxDurationMs),
  numberEncoding: z.literal('source-number-text-with-json-pointers'), records: z.array(cexioSourceHistoryRecordSchema).max(100),
}).strict().superRefine((result, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent CEX.IO account scope' });
  const duration = Date.parse(result.fetchedAt) - Date.parse(result.requestedAt);
  if (duration < 0 || duration > CEXIO_SOURCE_LIMITS.maxDurationMs || duration !== result.durationMs ||
      result.recordsReceived !== result.records.length || result.pageLimitReached !== (result.records.length === 100) ||
      result.source.endpoint !== `${CEXIO_SOURCE_PROVIDER.origin}${CEXIO_SOURCE_PROVIDER.pathPrefix}${result.scope.symbol}` ||
      new Set(result.records.map(record => record.sourceId)).size !== result.records.length) bad();
  result.records.forEach((record, index) => {
    if (record.row !== index || record.symbol !== result.scope.symbol ||
        (record.apiUserId !== null && record.apiUserId !== result.scope.apiUserId) ||
        record.sourceId !== `cex-io:${result.credentialFingerprint}:${record.symbol}:order:${record.id ?? record.orderId}`) bad();
  });
});
export type CexioSourceHistoryResult = z.infer<typeof cexioSourceHistoryResultSchema>;
export type CexioSourceHistoryActionResult = { ok: true; result: CexioSourceHistoryResult } | { ok: false; error: string };
export function cexioSourceHistoryJson(result: CexioSourceHistoryResult): string {
  return JSON.stringify(cexioSourceHistoryResultSchema.parse(result), null, 2);
}
export function cexioSourceHistoryCsv(input: CexioSourceHistoryResult): string {
  const result = cexioSourceHistoryResultSchema.parse(input);
  const rows: unknown[][] = [
    ['owner_id', result.ownerId], ['exchange', result.exchangeSlug], ['api_user_id', result.scope.apiUserId],
    ['symbol', result.scope.symbol], ['requested_at', result.requestedAt], ['fetched_at', result.fetchedAt],
    ['coverage', result.coverage], ['source_unit', result.sourceUnit], ['archive_only', result.archiveOnly],
    ['page_limit_reached', result.pageLimitReached], ['time_basis', result.timeBasis], ['tax_import', result.taxImport],
    ['source_endpoint', result.source.endpoint], ['notice', CEXIO_SOURCE_NOTICE], [],
    ['source_id', 'order_id', 'side_raw', 'status_raw', 'order_amount', 'order_price', 'remaining_amount', 'source_time_raw', 'last_tx_time_raw', 'maker_fee_rate_percent', 'taker_fee_rate_percent', 'source_fee_fields', 'source_json'],
    ...result.records.map(record => [record.sourceId, record.id ?? record.orderId, record.sideRaw, record.statusRaw,
      record.orderAmount, record.orderPrice, record.remainingAmount, record.sourceTimeRaw, record.lastTxTimeRaw,
      record.makerFeeRatePercent, record.takerFeeRatePercent, JSON.stringify(record.sourceFeeFields), JSON.stringify(record)]),
  ];
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^\s*[=+@\d.-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}

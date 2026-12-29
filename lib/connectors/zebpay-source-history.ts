import { z } from 'zod';

const DOC = 'https://github.com/zebpay/zebpay-api-references/blob/526bf1f5652a6e0b010140bc3df91f61285fd7a5/spot/api-reference/';
export const ZEBPAY_SOURCE_HISTORY_PROVIDER = {
  id: 'zebpay', name: 'ZebPay', adapterId: 'native:zebpay', adapterVersion: '2026-09-15.1',
  origin: 'https://sapi.zebpay.com', ordersPath: '/api/v2/ex/orders', fillsPath: '/api/v2/ex/order/fills',
  documentation: [`${DOC}private-endpoints.md`, `${DOC}authentication.md`, `${DOC}getting-started.md`],
  credentials: ['apiKey', 'secret'], sourceUnit: 'order',
} as const;
export const ZEBPAY_SOURCE_HISTORY_LIMITS = {
  maxOrders: 20, maxDetails: 5, maxFillsPerOrder: 100, maxFills: 500, maxRequests: 6,
  maxDays: 31, maxDurationMs: 30_000, requestTimeoutMs: 8_000,
  maxResponseBytes: 1_000_000, maxProviderBytes: 4_000_000, maxResultBytes: 2_000_000,
} as const;
export const ZEBPAY_SOURCE_HISTORY_NOTICE = 'ZebPay 거래쌍·주문 상태 하나의 첫 페이지에서 주문 최대 20건과 앞쪽 주문 5건의 체결 원자료를 확인해요. 체결은 주문당 최대 100건이며, 전체 기간의 체결내역은 아니에요. 수수료·세금 항목을 구분하고 세금 계산에는 반영하지 않아요.';
export const ZEBPAY_ORDER_FIELDS = ['orderId', 'clientOrderId', 'symbol', 'side', 'type', 'amount', 'price', 'timeInForce', 'filled', 'remaining', 'status', 'quoteOrderAmount', 'feeCurrency', 'fees', 'tax', 'tds', 'avgExecutedPrice', 'timestamp'] as const;
export const ZEBPAY_FILL_FIELDS = ['amount', 'price', 'cost', 'fees', 'intradayFees', 'tax', 'tds', 'totalFees', 'feeCurrency', 'createdAt', 'isMaker'] as const;
const text = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/);
const decimal = z.string().max(256).regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/).nullable();
const id = z.string().regex(/^\d{1,128}$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const symbol = z.string().regex(/^[A-Z0-9]{1,20}-[A-Z0-9]{1,20}$/).refine(v => v.split('-')[0] !== v.split('-')[1]);
const credential = z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/);
const orderStatus = z.enum(['ACTIVE', 'FILLED', 'CANCELLED']);
export const zebpaySourceHistoryScopeSchema = z.object({ exchangeSlug: z.literal('zebpay'), symbol, startDate: z.string().date(), endDate: z.string().date(), orderStatus }).strict();
export const zebpaySourceHistoryRequestSchema = zebpaySourceHistoryScopeSchema.extend({
  ownerId: z.string().guid(), credentials: z.object({ apiKey: credential, secret: credential }).strict(), readOnlyConfirmation: z.literal(true),
}).strict();
export type ZebpaySourceHistoryScope = z.infer<typeof zebpaySourceHistoryScopeSchema>;
export type ZebpaySourceHistoryRequest = z.infer<typeof zebpaySourceHistoryRequestSchema>;
const DAY = 86_400_000, KST = 32_400_000;
export function zebpaySourceHistoryTimeRange(scope: ZebpaySourceHistoryScope, now = Date.now()) {
  if (!Number.isSafeInteger(now) || now <= 0 || now > 8_640_000_000_000_000 - 100 * DAY || !zebpaySourceHistoryScopeSchema.strip().safeParse(scope).success) return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`), endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  const today = Math.floor((now + KST) / DAY) * DAY - KST;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime < 0 || endTime < startTime || endTime - startTime >= 31 * DAY || endTime >= today) return null;
  return { startTime, endTime };
}
const rawFields = { rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(64)).max(32), missingFields: z.array(z.string().max(32)).max(32), omittedFieldCount: z.number().int().min(0).max(1000) };
const orderFields = {
  orderId: id, clientOrderId: text.nullable(), symbol, sideRaw: text.nullable(), side: z.enum(['buy', 'sell']).nullable(),
  orderTypeRaw: text.nullable(), timeInForceRaw: text.nullable(), statusRaw: text.nullable(),
  orderAmount: decimal, orderPrice: decimal, filledAmount: decimal, remainingAmount: decimal, quoteOrderAmount: decimal, avgExecutedPrice: decimal,
  fees: decimal, tax: decimal, tds: decimal, feeCurrency: text.nullable(),
  sourceTimeRaw: text.nullable(), timestamp: z.null(), timeBasis: z.literal('source-unit-and-event-unverified'),
  sourceAmountUnits: z.literal('unverified'), economicValidation: z.literal('unverified'), ...rawFields,
};
function rawProjection(rawJson: string, numberPaths: string[], missing: string[], fields: readonly string[], projection: Record<string, unknown>): boolean {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(rawJson); } catch { return false; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !fields.includes(k)) ||
    Object.entries(projection).some(([key, value]) => value !== (raw[key] ?? null)) ||
    JSON.stringify(missing) !== JSON.stringify(fields.filter(k => !Object.hasOwn(raw, k))) || new Set(numberPaths).size !== numberPaths.length) return false;
  return numberPaths.every(path => /^\/[A-Za-z]+$/.test(path) && typeof raw[path.slice(1)] === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw[path.slice(1)] as string));
}
function validOrder(row: z.infer<z.ZodObject<typeof orderFields>>): boolean {
  return rawProjection(row.rawJson, row.jsonNumberPaths, row.missingFields, ZEBPAY_ORDER_FIELDS, {
    orderId: row.orderId, clientOrderId: row.clientOrderId, symbol: row.symbol, side: row.sideRaw, type: row.orderTypeRaw, timeInForce: row.timeInForceRaw, status: row.statusRaw,
    amount: row.orderAmount, price: row.orderPrice, filled: row.filledAmount, remaining: row.remainingAmount, quoteOrderAmount: row.quoteOrderAmount, avgExecutedPrice: row.avgExecutedPrice,
    fees: row.fees, tax: row.tax, tds: row.tds, feeCurrency: row.feeCurrency, timestamp: row.sourceTimeRaw,
  }) && row.side === (row.sideRaw === 'BUY' ? 'buy' : row.sideRaw === 'SELL' ? 'sell' : null);
}
export const zebpaySourceHistoryFillSchema = z.object({
  sourceId: z.string().regex(/^zebpay:document:[0-9a-f]{64}:\/data\/fills\/\d{1,2}$/), sourceUnit: z.literal('execution'),
  sourcePointer: z.string().regex(/^\/data\/fills\/\d{1,2}$/), documentHash: hash,
  identityBasis: z.literal('response-document-and-pointer-not-persistent-deduplication'), exchangeFillId: z.null(),
  amount: decimal, price: decimal, cost: decimal, fees: decimal, intradayFees: decimal, tax: decimal, tds: decimal, totalFees: decimal,
  feeCurrency: text.nullable(), sourceTimeRaw: text.nullable(), timestamp: z.null(), timeBasis: z.literal('source-unit-and-event-unverified'),
  isMaker: z.boolean().nullable(), sourceAmountUnits: z.literal('unverified'), economicValidation: z.literal('unverified'), ...rawFields,
}).strict().superRefine((row, ctx) => {
  if (row.sourceId !== `zebpay:document:${row.documentHash}:${row.sourcePointer}` || !rawProjection(row.rawJson, row.jsonNumberPaths, row.missingFields, ZEBPAY_FILL_FIELDS, {
    amount: row.amount, price: row.price, cost: row.cost, fees: row.fees, intradayFees: row.intradayFees, tax: row.tax, tds: row.tds, totalFees: row.totalFees,
    feeCurrency: row.feeCurrency, createdAt: row.sourceTimeRaw, isMaker: row.isMaker,
  })) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent ZebPay fill source' });
});
export type ZebpaySourceHistoryFill = z.infer<typeof zebpaySourceHistoryFillSchema>;
export const zebpaySourceHistoryDetailSchema = z.object({
  ...orderFields, documentHash: hash, fillsReceived: z.number().int().min(0).max(10_000).nullable(),
}).strict().superRefine((row, ctx) => { if (!validOrder(row)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent ZebPay order detail' }); });
export const zebpaySourceHistoryRecordSchema = z.object({
  ...orderFields, row: z.number().int().min(0).max(19), sourceId: z.string().regex(/^zebpay:document:[0-9a-f]{64}:\/data\/items\/\d{1,2}$/),
  sourceUnit: z.literal('order'), sourcePointer: z.string().regex(/^\/data\/items\/\d{1,2}$/), documentHash: hash,
  identityBasis: z.literal('response-document-and-pointer-not-persistent-deduplication'),
  detailStatus: z.enum(['not-requested', 'read', 'unavailable']), detail: zebpaySourceHistoryDetailSchema.nullable(), fills: z.array(zebpaySourceHistoryFillSchema).max(100).nullable(),
}).strict().superRefine((row, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent ZebPay order source' });
  if (!validOrder(row) || row.sourcePointer !== `/data/items/${row.row}` || row.sourceId !== `zebpay:document:${row.documentHash}:${row.sourcePointer}`) bad();
  if (row.detailStatus === 'read') {
    if (!row.detail || row.detail.orderId !== row.orderId || row.detail.symbol !== row.symbol || row.detail.sideRaw !== row.sideRaw ||
      (row.detail.fillsReceived === null ? row.fills !== null : row.fills === null || row.fills.length !== Math.min(100, row.detail.fillsReceived))) bad();
    row.fills?.forEach((fill, i) => { if (fill.documentHash !== row.detail?.documentHash || fill.sourcePointer !== `/data/fills/${i}`) bad(); });
  } else if (row.detail !== null || row.fills !== null) bad();
});
export type ZebpaySourceHistoryRecord = z.infer<typeof zebpaySourceHistoryRecordSchema>;
export const zebpaySourceHistoryCoverageSchema = z.object({
  complete: z.literal(false), mode: z.literal('first-order-page-with-bounded-order-fills'), ordersReceived: z.number().int().min(0).max(20),
  pageLimitReached: z.boolean(), providerHasMore: z.boolean().nullable(), reportedTotal: id.nullable(), reportedPages: id.nullable(),
  detailsRequested: z.number().int().min(0).max(5), detailsRead: z.number().int().min(0).max(5), detailsUnknown: z.number().int().min(0).max(5), detailsNotRequested: z.number().int().min(0).max(20),
  fillsReceived: z.number().int().min(0).max(50_000), fillsReturned: z.number().int().min(0).max(500), fillsTruncated: z.boolean(),
  stoppedReason: z.enum(['unavailable', 'credentials', 'rate', 'timeout', 'size']).nullable(),
  timeFilter: z.literal('provider-query-only-event-time-unverified'), ordering: z.literal('provider-order-unspecified'), retentionDays: z.null(),
}).strict();
export type ZebpaySourceHistoryCoverage = z.infer<typeof zebpaySourceHistoryCoverageSchema>;
export const zebpaySourceHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), adapterVersion: z.literal(ZEBPAY_SOURCE_HISTORY_PROVIDER.adapterVersion), adapterId: z.literal('native:zebpay'),
  ownerId: z.string().guid(), exchangeSlug: z.literal('zebpay'), credentialFingerprint: hash, scope: zebpaySourceHistoryScopeSchema,
  requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  // fetchedAt and durationMs end at the last successful source response, even
  // when a later detail attempt times out. They are not total action latency.
  timestampBasis: z.literal('last-successful-source-response'),
  source: z.object({ origin: z.literal('https://sapi.zebpay.com'), ordersPath: z.literal('/api/v2/ex/orders'), fillsPath: z.literal('/api/v2/ex/order/fills'), method: z.literal('GET'),
    documentation: z.array(z.string().url()).length(3), queryTimeUnit: z.literal('milliseconds'), startTime: z.number().int().safe(), endTime: z.number().int().safe(),
    accountOwnership: z.literal('api-key-authenticated-not-independently-verified'), orderStatusFilter: z.literal('provider-query-only'),
  }).strict(),
  status: z.literal('partial'), sourceUnit: z.literal('order'), coverage: zebpaySourceHistoryCoverageSchema,
  permissionVerification: z.literal('not-verified'), connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  numberEncoding: z.literal('source-number-text-with-json-pointers'), requestsMade: z.number().int().min(1).max(6), providerBytes: z.number().int().min(0).max(4_000_000), durationMs: z.number().int().min(0).max(30_000),
  page: z.object({ documentHash: hash, rawJson: z.string().min(2).max(2048), jsonNumberPaths: z.array(z.string().max(64)).max(4) }).strict(),
  records: z.array(zebpaySourceHistoryRecordSchema).max(20),
}).strict().superRefine((result, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent ZebPay result scope' });
  const c = result.coverage, rows = result.records, range = zebpaySourceHistoryTimeRange(result.scope, Date.parse(result.requestedAt));
  const read = rows.filter(r => r.detailStatus === 'read').length, attempted = rows.filter(r => r.detailStatus !== 'not-requested').length;
  const received = rows.reduce((n, r) => n + (r.detail?.fillsReceived ?? 0), 0), returned = rows.reduce((n, r) => n + (r.fills?.length ?? 0), 0);
  const duration = Date.parse(result.fetchedAt) - Date.parse(result.requestedAt);
  if (!range || result.source.startTime !== range.startTime || result.source.endTime !== range.endTime || duration !== result.durationMs ||
    c.ordersReceived !== rows.length || c.pageLimitReached !== (rows.length === 20) || c.detailsRequested !== attempted || c.detailsRead !== read ||
    c.detailsUnknown !== rows.filter(r => r.detailStatus !== 'not-requested' && r.fills === null).length || c.detailsNotRequested !== rows.length - attempted ||
    c.fillsReceived !== received || c.fillsReturned !== returned || c.fillsTruncated !== (received > returned) ||
    new Set(rows.map(r => r.orderId)).size !== rows.length || result.requestsMade !== attempted + 1 ||
    JSON.stringify(result.source.documentation) !== JSON.stringify(ZEBPAY_SOURCE_HISTORY_PROVIDER.documentation)) bad();
  rows.forEach((r, index) => { if (r.row !== index || r.symbol !== result.scope.symbol || r.documentHash !== result.page.documentHash || (index >= 5 && r.detailStatus !== 'not-requested')) bad(); });
  try {
    const p = JSON.parse(result.page.rawJson), paths = result.page.jsonNumberPaths;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !['currentPage', 'pageSize', 'totalNum', 'totalPage'].includes(k)) ||
      (p.currentPage != null && p.currentPage !== '1') || (p.pageSize != null && p.pageSize !== '20') ||
      c.reportedTotal !== (p.totalNum ?? null) || c.reportedPages !== (p.totalPage ?? null) ||
      (c.reportedTotal !== null && BigInt(c.reportedTotal) < BigInt(rows.length)) ||
      c.providerHasMore !== (c.reportedPages !== null ? BigInt(c.reportedPages) > 1n : c.reportedTotal !== null ? BigInt(c.reportedTotal) > BigInt(rows.length) : null) ||
      new Set(paths).size !== paths.length || paths.some(path => typeof p[path.slice(1)] !== 'string' || !/^\d+$/.test(p[path.slice(1)]))) bad();
  } catch { bad(); }
});
export type ZebpaySourceHistoryResult = z.infer<typeof zebpaySourceHistoryResultSchema>;
export type ZebpaySourceHistoryActionResult = { ok: true; result: ZebpaySourceHistoryResult } | { ok: false; error: string };
export function zebpaySourceHistoryMatchesRequest(result: ZebpaySourceHistoryResult, request: ZebpaySourceHistoryRequest): boolean {
  return result.ownerId === request.ownerId && result.exchangeSlug === request.exchangeSlug && result.scope.exchangeSlug === request.exchangeSlug && result.scope.symbol === request.symbol && result.scope.startDate === request.startDate && result.scope.endDate === request.endDate && result.scope.orderStatus === request.orderStatus;
}
export function zebpaySourceHistoryJson(result: ZebpaySourceHistoryResult): string { return JSON.stringify(zebpaySourceHistoryResultSchema.parse(result), null, 2); }
export function zebpaySourceHistoryCsv(input: ZebpaySourceHistoryResult): string {
  const r = zebpaySourceHistoryResultSchema.parse(input);
  const rows: unknown[][] = [ ['owner_id', r.ownerId], ['exchange', r.exchangeSlug], ['symbol', r.scope.symbol], ['order_status_query', r.scope.orderStatus], ['start_date_kst', r.scope.startDate], ['end_date_kst', r.scope.endDate],
    ['fetched_at', r.fetchedAt], ['timestamp_basis', r.timestampBasis], ['coverage', JSON.stringify(r.coverage)], ['tax_import', false], ['notice', ZEBPAY_SOURCE_HISTORY_NOTICE], [],
    ['source_unit', 'source_id', 'order_id', 'source_time_raw', 'amount', 'price', 'cost', 'fees', 'intraday_fees', 'tax', 'tds', 'total_fees', 'fee_currency', 'source_json'],
  ];
  for (const order of r.records) {
    rows.push(['order', order.sourceId, order.orderId, order.sourceTimeRaw, order.orderAmount, order.orderPrice, null, order.fees, null, order.tax, order.tds, null, order.feeCurrency, JSON.stringify(order)]);
    for (const fill of order.fills ?? []) rows.push(['execution', fill.sourceId, order.orderId, fill.sourceTimeRaw, fill.amount, fill.price, fill.cost, fill.fees, fill.intradayFees, fill.tax, fill.tds, fill.totalFees, fill.feeCurrency, JSON.stringify(fill)]);
  }
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^\s*[=+@\d.-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}

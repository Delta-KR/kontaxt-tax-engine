import { z } from 'zod';

export const ZAIF_ZOOMEX_HISTORY_VERSION = '2026-09-09.1';
export const ZAIF_ZOOMEX_HISTORY_MAX_RECORDS = 100;
export const ZAIF_ZOOMEX_HISTORY_MAX_BYTES = 2 * 1024 * 1024;
export const ZAIF_ZOOMEX_HISTORY_PROVIDERS = ['zaif', 'zoomex'] as const;
export type ZaifZoomexHistoryProvider = typeof ZAIF_ZOOMEX_HISTORY_PROVIDERS[number];
export const ZAIF_ZOOMEX_HISTORY_CAPABILITIES = {
  zaif: {
    credentials: ['apiKey', 'secret'], maxDays: 31, maxRecords: 100,
    constraints: 'Zaif 체결 자료의 첫 100건을 조회해요. 자기 체결은 나누지 않고 보관하며, 수수료·보너스 항목은 통화를 추정하거나 합산하지 않아요.',
    source: 'https://zaif-api-document.readthedocs.io/ja/latest/TradingAPI.html',
  },
  zoomex: {
    credentials: ['apiKey', 'secret'], maxDays: 7, maxRecords: 100,
    constraints: 'Zoomex 현물의 최대 7일·첫 100건을 조회해요. 원자료에 없는 체결 수량·거래금액·수수료 통화는 비워 두며 다음 페이지는 포함하지 않아요.',
    source: 'https://zoomexglobal.github.io/docs/zh-TW/v3/order/execution',
  },
} as const;
const DAY = 86_400_000;
const provider = z.enum(ZAIF_ZOOMEX_HISTORY_PROVIDERS);
const identifier = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/);
const decimal = z.string().min(1).max(256).regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/);
const credential = z.string().min(8).max(4096).regex(/^[\x21-\x7e]+$/);
const symbol = z.string().regex(/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/).refine((v) => v.split('/')[0] !== v.split('/')[1]);
export const zaifZoomexHistoryScopeSchema = z.object({
  exchangeSlug: provider, symbol, startDate: z.string().date(), endDate: z.string().date(),
}).strict();
export const zaifZoomexHistoryRequestSchema = zaifZoomexHistoryScopeSchema.extend({
  ownerId: z.string().guid(), credentials: z.object({ apiKey: credential, secret: credential }).strict(),
  readOnlyConfirmation: z.literal(true),
}).strict();
export type ZaifZoomexHistoryScope = z.infer<typeof zaifZoomexHistoryScopeSchema>;
export type ZaifZoomexHistoryRequest = z.infer<typeof zaifZoomexHistoryRequestSchema>;
export function isZaifZoomexHistoryProvider(value: unknown): value is ZaifZoomexHistoryProvider {
  return typeof value === 'string' && (ZAIF_ZOOMEX_HISTORY_PROVIDERS as readonly string[]).includes(value);
}
export function zaifZoomexHistoryTimeRange(scope: ZaifZoomexHistoryScope, now = Date.now()) {
  if (!zaifZoomexHistoryScopeSchema.strip().safeParse(scope).success || !Number.isSafeInteger(now)) return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime < Date.UTC(2009, 0, 1) ||
      endTime < startTime || endTime - startTime >= ZAIF_ZOOMEX_HISTORY_CAPABILITIES[scope.exchangeSlug].maxDays * DAY || endTime >= now) return null;
  return { startTime, endTime };
}
export const zaifZoomexHistoryFeeSchema = z.object({
  sourceField: z.enum(['fee', 'fee_amount', 'bonus', 'execFee']), currency: z.null(), cost: decimal.nullable(),
  semantics: z.literal('component-unverified'),
}).strict();
export const zaifZoomexHistoryRecordSchema = z.object({
  row: z.number().int().min(0).max(ZAIF_ZOOMEX_HISTORY_MAX_RECORDS - 1),
  id: identifier, orderId: identifier.nullable(), timestamp: z.number().int().safe().nonnegative(),
  symbol, side: z.enum(['buy', 'sell', 'self-trade']),
  price: decimal, amount: decimal.nullable(), cost: decimal.nullable(),
  fees: z.array(zaifZoomexHistoryFeeSchema).min(1).max(3),
  feeStatus: z.literal('source-components-not-totalled'), normalization: z.literal('source-fields-unverified'),
  rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(64),
  rawStatus: z.literal('source-row'),
}).strict();
export type ZaifZoomexHistoryRecord = z.infer<typeof zaifZoomexHistoryRecordSchema>;
export const zaifZoomexHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), ownerId: z.string().guid(), exchangeSlug: provider,
  adapterId: identifier, adapterVersion: z.literal(ZAIF_ZOOMEX_HISTORY_VERSION),
  credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/), scope: zaifZoomexHistoryScopeSchema,
  requestedRange: z.object({ startTime: z.number().int().safe(), endTime: z.number().int().safe() }).strict(),
  requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  status: z.literal('single-page'), coverage: z.literal('unverified'), permissionVerification: z.literal('not-verified'),
  connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  numberEncoding: z.literal('source-number-text-with-json-pointers'),
  recordsReceived: z.number().int().min(0).max(ZAIF_ZOOMEX_HISTORY_MAX_RECORDS),
  recordsOutsideRange: z.number().int().min(0).max(ZAIF_ZOOMEX_HISTORY_MAX_RECORDS),
  records: z.array(zaifZoomexHistoryRecordSchema).max(ZAIF_ZOOMEX_HISTORY_MAX_RECORDS),
}).strict().superRefine((result, ctx) => {
  const range = zaifZoomexHistoryTimeRange(result.scope, Date.parse(result.requestedAt));
  if (!range || range.startTime !== result.requestedRange.startTime || range.endTime !== result.requestedRange.endTime ||
      result.scope.exchangeSlug !== result.exchangeSlug || result.adapterId !== `direct:${result.exchangeSlug}` ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      result.records.length + result.recordsOutsideRange !== result.recordsReceived ||
      new Set(result.records.map((row) => row.row)).size !== result.records.length ||
      new Set(result.records.map((row) => row.id)).size !== result.records.length ||
      result.records.some((row) => row.symbol !== result.scope.symbol || row.timestamp < range.startTime || row.timestamp > range.endTime ||
        (result.exchangeSlug === 'zaif' ? row.orderId !== null || row.amount === null || row.cost !== null || row.fees.some((fee) => fee.sourceField === 'execFee') :
          row.orderId === null || row.side === 'self-trade' || row.fees.length !== 1 || row.fees[0].sourceField !== 'execFee'))) {
    ctx.addIssue({ code: 'custom', message: 'Invalid Zaif or Zoomex history evidence scope.' });
  }
});
export type ZaifZoomexHistoryResult = z.infer<typeof zaifZoomexHistoryResultSchema>;
export type ZaifZoomexHistoryActionResult = { ok: true; result: ZaifZoomexHistoryResult } | { ok: false; error: string; retryAt?: number };
export function zaifZoomexHistoryJson(result: ZaifZoomexHistoryResult) {
  return JSON.stringify(zaifZoomexHistoryResultSchema.parse(result), null, 2);
}
function csvCell(value: unknown) {
  const raw = value == null ? '' : String(value);
  const protect = /^\s*[=+@-]/.test(raw) || /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw);
  return `"${(protect ? `'${raw}` : raw).replace(/"/g, '""')}"`;
}
/** Evidence export only: not a mapped CSV or a ledger import format. */
export function zaifZoomexHistoryCsv(result: ZaifZoomexHistoryResult) {
  const checked = zaifZoomexHistoryResultSchema.parse(result);
  const metadata = [
    ['exchange', checked.exchangeSlug], ['symbol', checked.scope.symbol],
    ['start_date_kst', checked.scope.startDate], ['end_date_kst', checked.scope.endDate],
    ['pagination', checked.status], ['coverage', checked.coverage], ['tax_import', 'false'],
    ['permission_verification', checked.permissionVerification], ['connector_validation', checked.connectorValidation],
    ['economic_validation', checked.economicValidation], ['credential_fingerprint', checked.credentialFingerprint],
    ['scope_notice', 'One page of source records. Not complete history or an import template. Credential fingerprint is not verified account identity.'],
    ['fee_notice', 'Fee and bonus source fields may overlap. Do not total them. Null means unknown; fee currencies are not inferred.'],
    ['source_notice', 'Zaif rawJson retains the original execution-ID map key. Self-trades are not split. Zoomex missing execution values remain null.'],
    ['spreadsheet_notice', 'Numeric and formula-looking cells have one leading apostrophe. Use JSON for exact programmatic reading.'],
  ];
  const columns = ['row', 'id', 'orderId', 'timestamp', 'symbol', 'side', 'price', 'amount', 'cost', 'fees', 'feeStatus', 'rawJson', 'jsonNumberPaths'] as const;
  const rows = checked.records.map((row) => columns.map((key) => key === 'fees' || key === 'jsonNumberPaths' ? JSON.stringify(row[key]) : row[key]));
  return '\uFEFF' + [...metadata, [], [...columns], ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

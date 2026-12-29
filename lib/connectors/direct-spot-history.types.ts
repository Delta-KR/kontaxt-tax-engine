import { z } from 'zod';

export const DIRECT_SPOT_HISTORY_VERSION = '2026-09-09.1';
export const DIRECT_SPOT_HISTORY_MAX_RECORDS = 100;
export const DIRECT_SPOT_HISTORY_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const DIRECT_SPOT_HISTORY_PROVIDERS = ['binance-tr', 'ourbit', 'binance-th', 'pionex'] as const;
export type DirectSpotHistoryProvider = typeof DIRECT_SPOT_HISTORY_PROVIDERS[number];
const DAY = 86_400_000;
const provider = z.enum(DIRECT_SPOT_HISTORY_PROVIDERS);
const identifier = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/);
const credential = z.string().min(8).max(4096).regex(/^[\x21-\x7e]+$/);
const symbol = z.string().regex(/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/).refine((value) => {
  const [base, quote] = value.split('/');
  return base !== quote;
});
export const directSpotHistoryScopeSchema = z.object({
  exchangeSlug: provider, symbol, startDate: z.string().date(), endDate: z.string().date(),
}).strict();
export const directSpotHistoryRequestSchema = directSpotHistoryScopeSchema.extend({
  ownerId: z.string().guid(), credentials: z.object({ apiKey: credential, secret: credential }).strict(),
  readOnlyConfirmation: z.literal(true),
}).strict();
export type DirectSpotHistoryScope = z.infer<typeof directSpotHistoryScopeSchema>;
export type DirectSpotHistoryRequest = z.infer<typeof directSpotHistoryRequestSchema>;

export function isDirectSpotHistoryProvider(value: unknown): value is DirectSpotHistoryProvider {
  return typeof value === 'string' && (DIRECT_SPOT_HISTORY_PROVIDERS as readonly string[]).includes(value);
}
export function directSpotHistoryTimeRange(scope: DirectSpotHistoryScope, now = Date.now()) {
  if (!directSpotHistoryScopeSchema.strip().safeParse(scope).success || !Number.isSafeInteger(now)) return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) ||
      startTime < Date.UTC(2009, 0, 1) || endTime < startTime || endTime - startTime >= 31 * DAY || endTime >= now) return null;
  return { startTime, endTime };
}

const decimal = z.string().max(256).regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/);
export const directSpotHistoryRecordSchema = z.object({
  row: z.number().int().min(0).max(DIRECT_SPOT_HISTORY_MAX_RECORDS - 1),
  id: identifier, orderId: identifier, timestamp: z.number().int().safe().nonnegative(),
  symbol, side: z.enum(['buy', 'sell']), price: decimal, amount: decimal, cost: decimal.nullable(),
  fees: z.array(z.object({ currency: z.string().regex(/^[A-Z0-9]{1,16}$/), cost: decimal }).strict()).length(1),
  normalization: z.literal('source-fields-unverified'),
  rawJson: z.string().max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(64),
  rawStatus: z.literal('source-row'),
}).strict();
export type DirectSpotHistoryRecord = z.infer<typeof directSpotHistoryRecordSchema>;
export const directSpotHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), ownerId: z.string().guid(), exchangeSlug: provider,
  adapterId: identifier, adapterVersion: z.literal(DIRECT_SPOT_HISTORY_VERSION),
  credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/), scope: directSpotHistoryScopeSchema,
  requestedRange: z.object({ startTime: z.number().int().safe(), endTime: z.number().int().safe() }).strict(),
  requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  status: z.literal('single-page'), coverage: z.literal('unverified'), permissionVerification: z.literal('not-verified'),
  connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  numberEncoding: z.literal('source-number-text-with-json-pointers'),
  recordsReceived: z.number().int().min(0).max(DIRECT_SPOT_HISTORY_MAX_RECORDS),
  recordsOutsideRange: z.number().int().min(0).max(DIRECT_SPOT_HISTORY_MAX_RECORDS),
  records: z.array(directSpotHistoryRecordSchema).max(DIRECT_SPOT_HISTORY_MAX_RECORDS),
}).strict().superRefine((result, ctx) => {
  const range = directSpotHistoryTimeRange(result.scope, Date.parse(result.requestedAt));
  if (!range || range.startTime !== result.requestedRange.startTime || range.endTime !== result.requestedRange.endTime ||
      result.scope.exchangeSlug !== result.exchangeSlug || result.adapterId !== `direct:${result.exchangeSlug}` ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      result.records.length + result.recordsOutsideRange !== result.recordsReceived ||
      new Set(result.records.map((row) => row.row)).size !== result.records.length ||
      result.records.some((row) => row.symbol !== result.scope.symbol || row.timestamp < range.startTime || row.timestamp > range.endTime)) {
    ctx.addIssue({ code: 'custom', message: 'Invalid direct history evidence scope.' });
  }
});
export type DirectSpotHistoryResult = z.infer<typeof directSpotHistoryResultSchema>;
export type DirectSpotHistoryActionResult = { ok: true; result: DirectSpotHistoryResult } | { ok: false; error: string; retryAt?: number };

export function directSpotHistoryJson(result: DirectSpotHistoryResult) {
  return JSON.stringify(directSpotHistoryResultSchema.parse(result), null, 2);
}
function csvCell(value: unknown) {
  const raw = value == null ? '' : String(value);
  const protect = /^\s*[=+@-]/.test(raw) || /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw);
  return `"${(protect ? `'${raw}` : raw).replace(/"/g, '""')}"`;
}
export function directSpotHistoryCsv(result: DirectSpotHistoryResult) {
  const checked = directSpotHistoryResultSchema.parse(result);
  const metadata = [
    ['exchange', checked.exchangeSlug], ['symbol', checked.scope.symbol],
    ['start_date_kst', checked.scope.startDate], ['end_date_kst', checked.scope.endDate],
    ['pagination', checked.status], ['coverage', checked.coverage],
    ['permission_verification', checked.permissionVerification], ['tax_import', 'false'],
    ['connector_validation', checked.connectorValidation], ['economic_validation', checked.economicValidation],
    ['credential_fingerprint', checked.credentialFingerprint],
    ['scope_notice', 'One returned page only; no complete-history claim. Deposits, withdrawals and other activity excluded.'],
    ['fingerprint_notice', 'Credential scope only; not verified exchange account identity.'],
    ['numeric_notice', 'Source fields only. Missing cost is not calculated. JSON numeric tokens are exact text with JSON pointers.'],
    ['spreadsheet_notice', 'Numeric and formula-looking cells have one leading apostrophe. Use JSON for lossless programmatic import.'],
  ];
  const columns = ['row', 'id', 'orderId', 'timestamp', 'symbol', 'side', 'price', 'amount', 'cost', 'fees', 'rawStatus', 'rawJson', 'jsonNumberPaths'] as const;
  const rows = checked.records.map((row) => columns.map((key) => key === 'fees' || key === 'jsonNumberPaths' ? JSON.stringify(row[key]) : row[key]));
  return '\uFEFF' + [...metadata, [], [...columns], ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

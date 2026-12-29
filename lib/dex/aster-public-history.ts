import { z } from 'zod';

export const ASTER_PUBLIC_VERSION = '2026-09-10.1';
export const ASTER_PUBLIC_SOURCE_LABEL = 'Aster Chain public RPC';
export const ASTER_PUBLIC_INFO_URL = 'https://tapi.asterdex.com/info';
export const ASTER_PUBLIC_METHOD = 'aster_spotUserFills';
export const ASTER_PUBLIC_MAX_RECEIVED = 1000;
export const ASTER_PUBLIC_MAX_RECORDS = 500;
export const ASTER_PUBLIC_MAX_BYTES = 2 * 1024 * 1024;
export const ASTER_PUBLIC_EARLIEST_MS = 1772678119418;
/** First complete KST calendar day after the provider's genesis cutoff. */
export const ASTER_PUBLIC_MIN_DATE = '2026-03-06';
export const ASTER_PUBLIC_NOTICE = '공개된 현물 체결만 조회해요. 제공처 최대 1,000건 중 500건을 표시하고, 비공개 주문과 이전 내역은 빠질 수 있어요. 체결 ID와 수수료는 제공되지 않아요.';
export const ASTER_PUBLIC_DATE_NOTICE = '한국 시간 2026년 3월 6일부터 오늘 이전까지, 최대 7일을 골라 주세요.';
const index = z.number().int().nonnegative().safe();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const address = z.string().regex(/^0x[a-fA-F0-9]{40}$/).transform((value) => value.toLowerCase());
const symbol = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
const decimal = z.string().max(128).regex(/^\d+(?:\.\d+)?$/);

export const asterPublicScopeSchema = z.object({
  address, startDate: z.string().date(), endDate: z.string().date(), symbol: symbol.optional(),
}).strict();
export const asterPublicRequestSchema = asterPublicScopeSchema.extend({ ownerId: z.string().guid() }).strict();
export type AsterPublicRequest = z.infer<typeof asterPublicRequestSchema>;
export function asterPublicTimeRange(scope: z.infer<typeof asterPublicScopeSchema>, now = Date.now()) {
  if (!asterPublicScopeSchema.strip().safeParse(scope).success) return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  return Number.isSafeInteger(now) && startTime >= ASTER_PUBLIC_EARLIEST_MS && endTime >= startTime &&
    endTime - startTime < 7 * 86_400_000 && endTime < now ? { startTime, endTime } : null;
}

export const asterPublicRecordSchema = z.object({
  sourceId: z.string().regex(/^aster-public:[a-f0-9]{64}:\d{1,4}$/), sourceRow: index.max(999),
  symbol: symbol.nullable(), side: z.enum(['buy', 'sell']).nullable(),
  price: decimal.nullable(), amount: decimal.nullable(), timestamp: index.nullable(),
  id: z.null(), orderId: z.null(), fee: z.null(), feeCurrency: z.null(), base: z.null(), quote: z.null(),
  rawJson: z.string().max(4096), jsonNumberPaths: z.array(z.enum(['/price', '/qty', '/time'])).max(3),
  normalization: z.literal('source-fields-unverified'),
}).strict();
export const asterPublicResultSchema = z.object({
  schemaVersion: z.literal(1), ownerId: z.string().guid(), provider: z.literal('aster'),
  adapterVersion: z.literal(ASTER_PUBLIC_VERSION), sourceLabel: z.literal(ASTER_PUBLIC_SOURCE_LABEL),
  sourceMethod: z.literal(ASTER_PUBLIC_METHOD), networkChainId: z.null(),
  scope: asterPublicScopeSchema, requestedRange: z.object({ startTime: index, endTime: index }).strict(),
  actualRange: z.object({ startTime: index.nullable(), endTime: index.nullable() }).strict(),
  fetchedAt: z.string().datetime(), sourceDocumentId: digest,
  accountPrivacy: z.enum(['enabled', 'disabled']).nullable(), recordsAvailable: z.boolean(),
  recordsReceived: index.max(ASTER_PUBLIC_MAX_RECEIVED).nullable(),
  recordsReturned: index.max(ASTER_PUBLIC_MAX_RECORDS), displayLimitExcluded: index.max(ASTER_PUBLIC_MAX_RECEIVED).nullable(),
  providerLimitReached: z.boolean().nullable(), records: z.array(asterPublicRecordSchema).max(ASTER_PUBLIC_MAX_RECORDS),
  coverage: z.literal('single-response-public-subset-unverified'),
  sourceIdentity: z.literal('request-snapshot-row-only'), ownership: z.literal('not-verified'),
  sourceValidation: z.literal('synthetic-only'), taxImport: z.literal(false), valuation: z.null(),
}).strict().superRefine((value, ctx) => {
  const bad = () => ctx.addIssue({ code: 'custom', message: 'Inconsistent public source snapshot.' });
  const range = asterPublicTimeRange(value.scope, Date.parse(value.fetchedAt));
  if (!range || range.startTime !== value.requestedRange.startTime || range.endTime !== value.requestedRange.endTime) bad();
  const actual = value.actualRange;
  if ((actual.startTime !== null && (actual.startTime < value.requestedRange.startTime || actual.startTime > value.requestedRange.endTime)) ||
      (actual.endTime !== null && (actual.endTime < value.requestedRange.startTime || actual.endTime > value.requestedRange.endTime)) ||
      (actual.startTime !== null && actual.endTime !== null && actual.endTime < actual.startTime)) bad();
  if (value.recordsReturned !== value.records.length) bad();
  if (value.recordsAvailable) {
    if (value.recordsReceived === null || value.displayLimitExcluded === null ||
      value.recordsReceived !== value.recordsReturned + value.displayLimitExcluded ||
      value.recordsReturned !== Math.min(value.recordsReceived, ASTER_PUBLIC_MAX_RECORDS) ||
      value.providerLimitReached !== (value.recordsReceived === ASTER_PUBLIC_MAX_RECEIVED)) bad();
  } else if (value.records.length || value.recordsReceived !== null || value.displayLimitExcluded !== null || value.providerLimitReached !== null) bad();
  for (const [i, row] of value.records.entries()) {
    if (row.sourceRow !== i || row.sourceId !== `aster-public:${value.sourceDocumentId}:${i}` ||
      (value.scope.symbol !== undefined && row.symbol !== null && row.symbol !== value.scope.symbol) ||
      (row.timestamp !== null && (row.timestamp < (actual.startTime ?? value.requestedRange.startTime) ||
        row.timestamp > (actual.endTime ?? value.requestedRange.endTime)))) bad();
  }
});
export type AsterPublicResult = z.infer<typeof asterPublicResultSchema>;
export type AsterPublicActionResult = { ok: true; result: AsterPublicResult } | { ok: false; error: string };
export function asterPublicJson(result: AsterPublicResult) { return JSON.stringify(asterPublicResultSchema.parse(result), null, 2); }
function cell(value: unknown) {
  let s = String(value ?? '');
  if (/^\s*[=+@-]/.test(s) || /^\d/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}
/** Review export only. Nullable cells are explicitly described as unavailable, never zero. */
export function asterPublicCsv(result: AsterPublicResult) {
  const r = asterPublicResultSchema.parse(result);
  const rows: unknown[][] = [
    ['provider', r.sourceLabel], ['method', r.sourceMethod], ['address', r.scope.address], ['symbol_filter', r.scope.symbol ?? 'all'],
    ['coverage', r.coverage], ['notice', ASTER_PUBLIC_NOTICE], ['source_identity', r.sourceIdentity], ['tax_import', false],
    ['fetched_at', r.fetchedAt], ['start_kst', r.scope.startDate], ['end_kst', r.scope.endDate],
    ['actual_start_ms', r.actualRange.startTime], ['actual_end_ms', r.actualRange.endTime],
    ['account_privacy', r.accountPrivacy ?? 'unavailable'], ['records_available', r.recordsAvailable],
    ['records_received', r.recordsReceived ?? 'unavailable'], ['records_returned', r.recordsReturned],
    ['display_limit_excluded', r.displayLimitExcluded ?? 'unavailable'], ['provider_limit_reached', r.providerLimitReached ?? 'unavailable'],
    ['blank_cells', 'Unavailable source fields, not zero; trade/order IDs and fees are not provided'], [],
    ['source_id', 'source_row', 'native_symbol', 'side', 'timestamp_ms', 'price', 'amount', 'trade_id', 'order_id', 'fee', 'fee_currency', 'raw_json', 'json_number_paths'],
    ...r.records.map((v) => [v.sourceId, v.sourceRow, v.symbol, v.side, v.timestamp, v.price, v.amount, v.id, v.orderId, v.fee, v.feeCurrency, v.rawJson, JSON.stringify(v.jsonNumberPaths)]),
  ];
  return '\uFEFF' + rows.map((row) => row.map(cell).join(',')).join('\r\n');
}

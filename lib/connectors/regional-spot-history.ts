import { z } from 'zod';

export const REGIONAL_SPOT_HISTORY_VERSION = '2026-09-09.1';
export const REGIONAL_SPOT_HISTORY_MAX_RECORDS = 100;
export const REGIONAL_SPOT_HISTORY_MAX_BYTES = 2 * 1024 * 1024;
export const REGIONAL_SPOT_HISTORY_PROVIDERS = ['max-exchange', 'okcoin-japan', 'hashkey-exchange'] as const;
export type RegionalSpotHistoryProvider = typeof REGIONAL_SPOT_HISTORY_PROVIDERS[number];
export const REGIONAL_SPOT_HISTORY_CAPABILITIES = {
  'max-exchange': {
    status: 'source-read', maxDays: 31, historyDays: null, requiresPassword: false,
    requiresAccessConfirmation: false,
    accessNotice: 'MAX의 본인 인증을 마친 계정에서 조회 전용 API 키를 준비해 주세요. 이 연결은 기본 현물 계정만 읽어요.',
    source: 'https://max-api.maicoin.com/api/doc/external/v3',
  },
  'okcoin-japan': {
    status: 'source-read', maxDays: 31, historyDays: 89, requiresPassword: true,
    requiresAccessConfirmation: true,
    accessNotice: 'OKJ에서 V5로 전환한 계정인지 확인해 주세요. API 키는 Read 권한으로 준비하고, 최근 89일 안의 내역을 조회해 주세요.',
    source: 'https://dev.okj.com/apidoc/v5/en/',
  },
  'hashkey-exchange': {
    status: 'source-read', maxDays: 28, historyDays: 28, requiresPassword: false,
    requiresAccessConfirmation: true,
    accessNotice: 'HashKey 홍콩 계정의 담당자를 통해 API 사용 승인을 받았는지 확인해 주세요. 시스템에서 발급한 조회 전용 HMAC 키로 최근 28일 내역을 읽어요.',
    source: 'https://docs.hashkey.com/hk/en/index.html',
  },
  bit2me: {
    status: 'auth-contract-unresolved', maxDays: 31, historyDays: null, requiresPassword: false,
    requiresAccessConfirmation: true,
    accessNotice: 'Bit2Me는 공식 인증 문서의 nonce 시간 단위와 계정 발급 조건을 확인 중이에요. 확인 전에는 API 연결을 열지 않아요.',
    source: 'https://api.bit2me.com/openapi.json',
  },
} as const;
const DAY = 86_400_000;
const provider = z.enum(REGIONAL_SPOT_HISTORY_PROVIDERS);
const identifier = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/);
const currency = z.string().regex(/^[A-Za-z0-9]{1,16}$/);
const decimal = z.string().min(1).max(256).regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/);
const credential = z.string().min(8).max(4096).regex(/^[\x21-\x7e]+$/);
const symbol = z.string().regex(/^[A-Z0-9]{1,16}\/[A-Z0-9]{1,16}$/).refine((v) => v.split('/')[0] !== v.split('/')[1]);
export const regionalSpotHistoryScopeSchema = z.object({
  exchangeSlug: provider, symbol, startDate: z.string().date(), endDate: z.string().date(),
}).strict();
export const regionalSpotHistoryRequestSchema = regionalSpotHistoryScopeSchema.extend({
  ownerId: z.string().guid(),
  credentials: z.object({ apiKey: credential, secret: credential, password: credential.optional() }).strict(),
  readOnlyConfirmation: z.literal(true), accessConfirmation: z.literal(true).optional(),
}).strict().superRefine((value, ctx) => {
  const capability = REGIONAL_SPOT_HISTORY_CAPABILITIES[value.exchangeSlug];
  if ((capability.requiresPassword && !value.credentials.password) ||
      (!capability.requiresPassword && value.credentials.password !== undefined) ||
      (capability.requiresAccessConfirmation && value.accessConfirmation !== true)) {
    ctx.addIssue({ code: 'custom', message: 'Regional API access requirements are not confirmed.' });
  }
});
export type RegionalSpotHistoryScope = z.infer<typeof regionalSpotHistoryScopeSchema>;
export type RegionalSpotHistoryRequest = z.infer<typeof regionalSpotHistoryRequestSchema>;
export function isRegionalSpotHistoryProvider(value: unknown): value is RegionalSpotHistoryProvider {
  return typeof value === 'string' && (REGIONAL_SPOT_HISTORY_PROVIDERS as readonly string[]).includes(value);
}
export function regionalSpotHistoryTimeRange(scope: RegionalSpotHistoryScope, now = Date.now()) {
  if (!regionalSpotHistoryScopeSchema.strip().safeParse(scope).success || !Number.isSafeInteger(now)) return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  const { maxDays } = REGIONAL_SPOT_HISTORY_CAPABILITIES[scope.exchangeSlug];
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime < Date.UTC(2009, 0, 1) ||
      endTime < startTime || endTime - startTime >= maxDays * DAY || endTime >= now) return null;
  return { startTime, endTime };
}

// Components are independent source observations, potentially redundant. They
// MUST NOT be summed: HK exposes overlapping representations and MAX self-trades
// expose two sides. A null amount/currency is unknown, never zero or quote currency.
export const regionalSpotHistoryFeeSchema = z.object({
  sourceField: identifier, currency: currency.nullable(), cost: decimal.nullable(),
  semantics: z.enum(['charge', 'charge-negative-rebate-positive', 'component-unverified']),
}).strict();
export const regionalSpotHistoryRecordSchema = z.object({
  row: z.number().int().min(0).max(REGIONAL_SPOT_HISTORY_MAX_RECORDS - 1),
  id: identifier, orderId: identifier, accountId: identifier.nullable(),
  timestamp: z.number().int().safe().nonnegative(), symbol, side: z.enum(['buy', 'sell', 'self-trade']),
  price: decimal, amount: decimal, cost: decimal.nullable(),
  fees: z.array(regionalSpotHistoryFeeSchema).min(1).max(8),
  feeStatus: z.literal('source-components-not-totalled'), normalization: z.literal('source-fields-unverified'),
  rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(64),
  rawStatus: z.literal('source-row'),
}).strict();
export type RegionalSpotHistoryRecord = z.infer<typeof regionalSpotHistoryRecordSchema>;
export const regionalSpotHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), ownerId: z.string().guid(), exchangeSlug: provider,
  adapterId: identifier, adapterVersion: z.literal(REGIONAL_SPOT_HISTORY_VERSION),
  credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/), scope: regionalSpotHistoryScopeSchema,
  requestedRange: z.object({ startTime: z.number().int().safe(), endTime: z.number().int().safe() }).strict(),
  requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  status: z.literal('single-page'), coverage: z.literal('unverified'), permissionVerification: z.literal('not-verified'),
  connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  numberEncoding: z.literal('source-number-text-with-json-pointers'),
  recordsReceived: z.number().int().min(0).max(REGIONAL_SPOT_HISTORY_MAX_RECORDS),
  recordsOutsideRange: z.number().int().min(0).max(REGIONAL_SPOT_HISTORY_MAX_RECORDS),
  records: z.array(regionalSpotHistoryRecordSchema).max(REGIONAL_SPOT_HISTORY_MAX_RECORDS),
}).strict().superRefine((result, ctx) => {
  const range = regionalSpotHistoryTimeRange(result.scope, Date.parse(result.requestedAt));
  const oldestDays = REGIONAL_SPOT_HISTORY_CAPABILITIES[result.exchangeSlug].historyDays;
  if (!range || range.startTime !== result.requestedRange.startTime || range.endTime !== result.requestedRange.endTime ||
      (oldestDays !== null && range.startTime < Date.parse(result.requestedAt) - oldestDays * DAY) ||
      result.scope.exchangeSlug !== result.exchangeSlug || result.adapterId !== `direct:${result.exchangeSlug}` ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      result.records.length + result.recordsOutsideRange !== result.recordsReceived ||
      new Set(result.records.map((row) => row.row)).size !== result.records.length ||
      new Set(result.records.map((row) => JSON.stringify([row.accountId, row.id]))).size !== result.records.length ||
      result.records.some((row) => row.symbol !== result.scope.symbol || row.timestamp < range.startTime || row.timestamp > range.endTime ||
        (row.side === 'self-trade' && result.exchangeSlug !== 'max-exchange'))) {
    ctx.addIssue({ code: 'custom', message: 'Invalid regional history evidence scope.' });
  }
});
export type RegionalSpotHistoryResult = z.infer<typeof regionalSpotHistoryResultSchema>;
export type RegionalSpotHistoryActionResult = { ok: true; result: RegionalSpotHistoryResult } | { ok: false; error: string; retryAt?: number };
export function regionalSpotHistoryJson(result: RegionalSpotHistoryResult) {
  return JSON.stringify(regionalSpotHistoryResultSchema.parse(result), null, 2);
}
function csvCell(value: unknown) {
  const raw = value == null ? '' : String(value);
  const protect = /^\s*[=+@-]/.test(raw) || /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw);
  return `"${(protect ? `'${raw}` : raw).replace(/"/g, '""')}"`;
}
export function regionalSpotHistoryCsv(result: RegionalSpotHistoryResult) {
  const checked = regionalSpotHistoryResultSchema.parse(result);
  const metadata = [
    ['exchange', checked.exchangeSlug], ['symbol', checked.scope.symbol],
    ['start_date_kst', checked.scope.startDate], ['end_date_kst', checked.scope.endDate],
    ['pagination', checked.status], ['coverage', checked.coverage], ['tax_import', 'false'],
    ['permission_verification', checked.permissionVerification], ['connector_validation', checked.connectorValidation],
    ['economic_validation', checked.economicValidation], ['credential_fingerprint', checked.credentialFingerprint],
    ['scope_notice', 'One page of source records. Not complete history. Credential fingerprint is not verified exchange account identity.'],
    ['fee_notice', 'Fee components may overlap. Do not total or allocate them. Null means unknown. OKJ negative fees are charges, positive are rebates.'],
    ['spreadsheet_notice', 'Numeric and formula-looking cells have one leading apostrophe. Use JSON for exact programmatic import.'],
  ];
  const columns = ['row', 'id', 'orderId', 'accountId', 'timestamp', 'symbol', 'side', 'price', 'amount', 'cost', 'fees', 'feeStatus', 'rawJson', 'jsonNumberPaths'] as const;
  const rows = checked.records.map((row) => columns.map((key) => key === 'fees' || key === 'jsonNumberPaths' ? JSON.stringify(row[key]) : row[key]));
  return '\uFEFF' + [...metadata, [], [...columns], ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

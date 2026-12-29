import { z } from 'zod';

export const GOPAX_SOURCE_VERSION = '2026-09-28.1';
export const GOPAX_SOURCE_PROVIDER = {
  id: 'gopax', name: 'GOPAX', adapterId: 'native:gopax',
  origin: 'https://api.gopax.co.kr', path: '/trades',
  endpoint: 'https://api.gopax.co.kr/trades',
  documentation: 'https://gopax.github.io/API/#c3c0208b04',
  authentication: 'https://gopax.github.io/API/#ce7156229f',
} as const;
export const GOPAX_SOURCE_LIMITS = {
  maxRecords: 100, maxRequests: 1, maxDurationMs: 30_000,
  maxResponseBytes: 1_000_000, maxResultBytes: 2_000_000,
} as const;
export const GOPAX_SOURCE_NOTICE = '고팍스 거래쌍 하나의 최근 체결을 한 페이지당 최대 100건 조회해요. 거래소의 최근 한 달 조회 범위 안에서 이전 체결을 직접 요청할 수 있어요. 전체 이력의 완료 여부와 키 권한은 확인하지 않으며 세금 장부에는 반영하지 않아요.';
export const GOPAX_SOURCE_FIELDS = ['id', 'orderId', 'baseAmount', 'quoteAmount', 'fee', 'feeAsset', 'price', 'timestamp', 'side', 'tradingPairName', 'position'] as const;
const nativeId = z.string().regex(/^[1-9]\d{0,127}$/);
const symbol = z.string().regex(/^[A-Z0-9]{1,30}-[A-Z0-9]{1,30}$/).refine(value => { const [base, quote] = value.split('-'); return base !== quote; });
const credential = z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/);
const secret = z.string().min(8).max(512).regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(value => value.length % 4 === 0);
const scalar = z.string().max(256).regex(/^[^\u0000-\u001f\u007f]*$/).nullable();
const decimal = z.string().max(256).regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/).nullable();
const numberText = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
export const GOPAX_SENSITIVE_FIELD = /^(?:.*[_-])?(?:api[_-]?key|secret|secret[_-]?key|password|passphrase|signature|authorization|cookie|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|access[_-]?key)$/i;
export const gopaxSourceHistoryRequestSchema = z.object({
  ownerId: z.string().guid(), exchangeSlug: z.literal('gopax'), symbol,
  pastmax: nativeId.nullable().default(null),
  credentials: z.object({ apiKey: credential, secret }).strict(),
  readOnlyConfirmation: z.literal(true),
}).strict().superRefine((q, ctx) => {
  if (Object.values(q.credentials).some(value => q.symbol.includes(value) || q.pastmax?.includes(value)))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Scope contains credentials' });
});
export type GopaxSourceHistoryRequest = z.infer<typeof gopaxSourceHistoryRequestSchema>;
export const gopaxSourceHistoryScopeSchema = z.object({
  exchangeSlug: z.literal('gopax'), symbol, pastmax: nativeId.nullable(),
  limit: z.literal(100), deepSearch: z.literal(false),
}).strict();

/** The full row contains JSON numbers encoded as exact source text. No economics are inferred. */
function sourceObject(rawJson: string, paths: string[]): Record<string, unknown> | null {
  try {
    if (new TextEncoder().encode(rawJson).byteLength > 65_536) return null;
    const raw = JSON.parse(rawJson);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || JSON.stringify(raw) !== rawJson || new Set(paths).size !== paths.length) return null;
    let nodes = 0;
    const safe = (value: unknown, depth: number): boolean => {
      if (++nodes > 4096 || depth > 12) return false;
      if (value === null || typeof value === 'boolean') return true;
      if (typeof value === 'string') return value.length <= 16_384;
      if (Array.isArray(value)) return value.every(item => safe(item, depth + 1));
      if (value && typeof value === 'object') return Object.entries(value).every(([key, item]) =>
        key.length <= 128 && !['__proto__', 'prototype', 'constructor'].includes(key) && !GOPAX_SENSITIVE_FIELD.test(key) && safe(item, depth + 1));
      return false;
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
    return raw;
  } catch { return null; }
}
export const gopaxSourceHistoryRecordSchema = z.object({
  row: z.number().int().min(0).max(99), sourceId: z.string().max(350),
  sourcePointer: z.string().regex(/^\/(?:[0-9]|[1-9][0-9])$/), sourceUnit: z.literal('execution'),
  tradeId: nativeId, orderId: nativeId, symbol,
  sideRaw: scalar, side: z.enum(['buy', 'sell']).nullable(),
  baseAmount: decimal, quoteAmount: decimal, price: decimal, fee: decimal,
  feeAsset: scalar, sourceTimeRaw: scalar, positionRaw: scalar,
  rawJson: z.string().min(2).max(65_536), jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
  missingFields: z.array(z.enum(GOPAX_SOURCE_FIELDS)).max(GOPAX_SOURCE_FIELDS.length),
}).strict().superRefine((r, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Gopax source record' });
  const raw = sourceObject(r.rawJson, r.jsonNumberPaths);
  if (!raw) { bad(); return; }
  const projection = { id: r.tradeId, orderId: r.orderId, tradingPairName: r.symbol,
    side: r.sideRaw, baseAmount: r.baseAmount, quoteAmount: r.quoteAmount, price: r.price,
    fee: r.fee, feeAsset: r.feeAsset, timestamp: r.sourceTimeRaw, position: r.positionRaw };
  if (Object.entries(projection).some(([field, value]) => value !== (raw[field] ?? null)) ||
      r.sourcePointer !== `/${r.row}` || r.side !== (r.sideRaw === 'buy' || r.sideRaw === 'sell' ? r.sideRaw : null) ||
      JSON.stringify(r.missingFields) !== JSON.stringify(GOPAX_SOURCE_FIELDS.filter(field => !Object.hasOwn(raw, field)))) bad();
});
export type GopaxSourceHistoryRecord = z.infer<typeof gopaxSourceHistoryRecordSchema>;
export const gopaxSourceHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), adapterVersion: z.literal(GOPAX_SOURCE_VERSION), adapterId: z.literal('native:gopax'),
  ownerId: z.string().guid(), exchangeSlug: z.literal('gopax'), credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  scope: gopaxSourceHistoryScopeSchema, requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  source: z.object({
    endpoint: z.literal(GOPAX_SOURCE_PROVIDER.endpoint), method: z.literal('GET'),
    documentation: z.literal(GOPAX_SOURCE_PROVIDER.documentation), authentication: z.literal(GOPAX_SOURCE_PROVIDER.authentication),
    accountOwnership: z.literal('api-key-authenticated-not-independently-verified'),
    signatureBasis: z.literal('timestamp-method-path-no-query-hmac-sha512'),
  }).strict(),
  status: z.literal('single-page'), sourceUnit: z.literal('execution'), coverage: z.literal('incomplete'),
  dateFilter: z.literal('not-applied'), retention: z.literal('provider-recent-month'),
  timeBasis: z.literal('source-time-unverified'), permissionVerification: z.literal('not-verified'),
  connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  providerHasMore: z.null(), nextPastmax: nativeId.nullable(), pageLimitReached: z.boolean(),
  recordsReceived: z.number().int().min(0).max(100), requestsMade: z.literal(1),
  providerBytes: z.number().int().min(0).max(GOPAX_SOURCE_LIMITS.maxResponseBytes),
  durationMs: z.number().int().min(0).max(GOPAX_SOURCE_LIMITS.maxDurationMs),
  numberEncoding: z.literal('source-number-text-with-json-pointers'),
  records: z.array(gopaxSourceHistoryRecordSchema).max(100),
}).strict().superRefine((r, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Gopax page scope' });
  if (r.records.some(row => !nativeId.safeParse(row.tradeId).success) || (r.scope.pastmax !== null && !nativeId.safeParse(r.scope.pastmax).success)) { bad(); return; }
  const duration = Date.parse(r.fetchedAt) - Date.parse(r.requestedAt);
  const minimum = r.records.reduce<string | null>((min, row) => min === null || BigInt(row.tradeId) < BigInt(min) ? row.tradeId : min, null);
  if (duration < 0 || duration !== r.durationMs || r.recordsReceived !== r.records.length ||
      r.pageLimitReached !== (r.records.length === 100) || r.nextPastmax !== minimum ||
      new Set(r.records.map(row => row.tradeId)).size !== r.records.length ||
      new TextEncoder().encode(JSON.stringify(r)).byteLength > GOPAX_SOURCE_LIMITS.maxResultBytes) bad();
  r.records.forEach((row, index) => {
    if (row.row !== index || row.symbol !== r.scope.symbol ||
        row.sourceId !== `gopax:${r.credentialFingerprint}:${r.scope.symbol}:trade:${row.tradeId}` ||
        (r.scope.pastmax !== null && BigInt(row.tradeId) >= BigInt(r.scope.pastmax))) bad();
  });
});
export type GopaxSourceHistoryResult = z.infer<typeof gopaxSourceHistoryResultSchema>;
export type GopaxSourceHistoryActionResult = { ok: true; result: GopaxSourceHistoryResult } | { ok: false; error: string };
export function gopaxSourceHistoryMatchesRequest(result: GopaxSourceHistoryResult, request: GopaxSourceHistoryRequest): boolean {
  const q = gopaxSourceHistoryRequestSchema.safeParse(request);
  return q.success && gopaxSourceHistoryResultSchema.safeParse(result).success && result.ownerId === q.data.ownerId &&
    result.exchangeSlug === q.data.exchangeSlug && result.scope.symbol === q.data.symbol && result.scope.pastmax === q.data.pastmax;
}
export function gopaxSourceHistoryJson(result: GopaxSourceHistoryResult): string {
  return JSON.stringify(gopaxSourceHistoryResultSchema.parse(result), null, 2);
}
export function gopaxSourceHistoryCsv(input: GopaxSourceHistoryResult): string {
  const r = gopaxSourceHistoryResultSchema.parse(input);
  const rows: unknown[][] = [
    ['exchange', r.exchangeSlug], ['owner_id', r.ownerId], ['symbol', r.scope.symbol], ['pastmax', r.scope.pastmax],
    ['deep_search', false], ['limit', 100], ['requested_at', r.requestedAt], ['fetched_at', r.fetchedAt],
    ['coverage', r.coverage], ['retention', r.retention], ['date_filter', r.dateFilter], ['next_pastmax', r.nextPastmax],
    ['provider_has_more', 'unknown'], ['page_limit_reached', r.pageLimitReached], ['permission_verification', r.permissionVerification],
    ['economic_validation', r.economicValidation], ['tax_import', false], ['credential_fingerprint', r.credentialFingerprint],
    ['fingerprint_notice', 'Credential scope only; not verified exchange account identity.'],
    ['source_endpoint', r.source.endpoint], ['number_encoding', r.numberEncoding], ['notice', GOPAX_SOURCE_NOTICE], [],
    ['source_id', 'trade_id', 'order_id', 'symbol', 'side_raw', 'base_amount', 'quote_amount', 'price', 'fee', 'fee_asset', 'timestamp_raw', 'position_raw', 'raw_json', 'json_number_paths', 'missing_fields'],
    ...r.records.map(row => [row.sourceId, row.tradeId, row.orderId, row.symbol, row.sideRaw, row.baseAmount, row.quoteAmount,
      row.price, row.fee, row.feeAsset, row.sourceTimeRaw, row.positionRaw, row.rawJson, JSON.stringify(row.jsonNumberPaths), JSON.stringify(row.missingFields)]),
  ];
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^\s*[=+@\d.-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}

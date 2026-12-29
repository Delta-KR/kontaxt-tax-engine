import { z } from 'zod';

export const COINSTORE_SOURCE_VERSION = '2026-09-10.1';
export const COINSTORE_SOURCE_ENDPOINT = 'https://api.coinstore.com/api/trade/match/accountMatches';
export const COINSTORE_SOURCE_DOCS = 'https://coinstore-openapi.github.io/en/index.html#get-user-39-s-latest-trade';
export const COINSTORE_SOURCE_LIMITS = { maxRecords: 20, maxRequests: 1, maxDurationMs: 30_000, maxResponseBytes: 512_000, maxResultBytes: 1_000_000 } as const;
export const COINSTORE_SOURCE_NOTICE = 'Coinstore 거래쌍 코드 하나의 첫 체결 페이지 최대 20건을 가져와요. 체결 시각의 단위와 수수료 통화 ID의 대응 관계는 확인되지 않아 원문으로 표시해요. 전체 거래내역이나 세금 계산에 반영한 결과는 아니에요.';
export const COINSTORE_SOURCE_FIELDS = ['id', 'remainingQty', 'matchRole', 'feeCurrencyId', 'acturalFeeRate', 'role', 'accountId', 'instrumentId', 'baseCurrencyId', 'quoteCurrencyId', 'execQty', 'orderState', 'matchId', 'orderId', 'side', 'execAmt', 'selfDealingQty', 'tradeId', 'fee', 'matchTime', 'seq', 'symbol', 'symbolCode'] as const;
const id = z.string().regex(/^\d{1,128}$/).nullable();
const decimal = z.string().max(256).regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/).nullable();
const sourceScalar = z.string().max(256).regex(/^[^\u0000-\u001f\u007f]*$/).nullable();
const nativeSymbol = z.string().trim().regex(/^[A-Za-z0-9]{2,40}$/).transform(value => value.toLowerCase());
const secret = z.string().min(8).max(256).regex(/^[\x21-\x7e]+$/);
export const coinstoreSourceHistoryRequestSchema = z.object({ ownerId: z.string().guid(), exchangeSlug: z.literal('coinstore'), symbol: nativeSymbol,
  credentials: z.object({ apiKey: secret, secret }).strict(), readOnlyConfirmation: z.literal(true),
}).strict();
export type CoinstoreSourceHistoryRequest = z.infer<typeof coinstoreSourceHistoryRequestSchema>;
export const coinstoreSourceHistoryScopeSchema = z.object({ exchangeSlug: z.literal('coinstore'), symbol: nativeSymbol, pageNum: z.literal(1), pageSize: z.literal(20) }).strict();
const fields = z.enum(COINSTORE_SOURCE_FIELDS);
export const coinstoreSourceHistoryRecordSchema = z.object({
  row: z.number().int().min(0).max(19), sourceId: z.string().max(220), sourcePointer: z.string().regex(/^\/data\/(?:[0-9]|1[0-9])$/),
  id, matchId: id, tradeId: id, orderId: id, accountId: id, instrumentId: id, baseCurrencyId: id, quoteCurrencyId: id,
  matchTimeRaw: id, matchTimeUnit: z.literal('unverified'), timestamp: z.null(),
  sideRaw: sourceScalar, side: z.enum(['buy', 'sell']).nullable(), execQty: decimal, execAmt: decimal, fee: decimal, feeCurrencyId: id, feeCurrency: z.null(),
  sourceUnit: z.literal('execution'), normalization: z.literal('source-fields-unverified'), symbolAttribution: z.literal('request-only-unverified'),
  rawJson: z.string().max(32768), jsonNumberPaths: z.array(z.string().max(64)).max(COINSTORE_SOURCE_FIELDS.length), missingFields: z.array(fields).max(COINSTORE_SOURCE_FIELDS.length), omittedFieldCount: z.number().int().min(0).max(1000),
}).strict().superRefine((record, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Coinstore source record' });
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(record.rawJson); } catch { bad(); return; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.entries(raw).some(([key, value]) => !fields.safeParse(key).success || !sourceScalar.safeParse(value).success)) { bad(); return; }
  const projected = { id: record.id, matchId: record.matchId, tradeId: record.tradeId, orderId: record.orderId, accountId: record.accountId, instrumentId: record.instrumentId, baseCurrencyId: record.baseCurrencyId, quoteCurrencyId: record.quoteCurrencyId, matchTime: record.matchTimeRaw, side: record.sideRaw, execQty: record.execQty, execAmt: record.execAmt, fee: record.fee, feeCurrencyId: record.feeCurrencyId };
  if (Object.entries(projected).some(([key, value]) => value !== (raw[key] ?? null)) || record.sourcePointer !== `/data/${record.row}` || (!record.id && !record.matchId && !record.tradeId)) bad();
  if (record.side !== (record.sideRaw === '1' ? 'buy' : record.sideRaw === '-1' ? 'sell' : null)) bad();
  const missing = COINSTORE_SOURCE_FIELDS.filter(key => !Object.hasOwn(raw, key));
  if (JSON.stringify(record.missingFields) !== JSON.stringify(missing) || new Set(record.jsonNumberPaths).size !== record.jsonNumberPaths.length || record.jsonNumberPaths.some(path => !/^\/[A-Za-z]+$/.test(path) || typeof raw[path.slice(1)] !== 'string' || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw[path.slice(1)] as string))) bad();
});
export type CoinstoreSourceHistoryRecord = z.infer<typeof coinstoreSourceHistoryRecordSchema>;
export const coinstoreSourceHistoryResultSchema = z.object({
  schemaVersion: z.literal(1), adapterVersion: z.literal(COINSTORE_SOURCE_VERSION), ownerId: z.string().guid(), exchangeSlug: z.literal('coinstore'), adapterId: z.literal('native:coinstore'),
  credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/), scope: coinstoreSourceHistoryScopeSchema, requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  source: z.object({ endpoint: z.literal(COINSTORE_SOURCE_ENDPOINT), method: z.literal('GET'), docs: z.literal(COINSTORE_SOURCE_DOCS), responseSymbolScope: z.literal('request-only-unverified'), accountOwnership: z.literal('api-key-authenticated-not-independently-verified') }).strict(),
  status: z.literal('single-page'), sourceUnit: z.literal('execution'), timeBasis: z.literal('source-time-unit-unverified'), dateFilter: z.literal('not-applied'), permissionVerification: z.literal('not-verified'), connectorValidation: z.literal('synthetic-only'), economicValidation: z.literal('unverified'), taxImport: z.literal(false),
  coverage: z.literal('unverified'), retention: z.null(), providerHasMore: z.null(), pageLimitReached: z.boolean(), recordsReceived: z.number().int().min(0).max(20),
  requestsMade: z.literal(1), providerBytes: z.number().int().min(0).max(512000), durationMs: z.number().int().min(0).max(30000), numberEncoding: z.literal('source-number-text-with-json-pointers'), records: z.array(coinstoreSourceHistoryRecordSchema).max(20),
}).strict().superRefine((result, ctx) => {
  const bad = () => ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Inconsistent Coinstore request scope' });
  if (Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) || Date.parse(result.fetchedAt) - Date.parse(result.requestedAt) > 30000 || result.durationMs !== Date.parse(result.fetchedAt) - Date.parse(result.requestedAt) || result.recordsReceived !== result.records.length || result.pageLimitReached !== (result.records.length === 20)) bad();
  if (new Set(result.records.map(row => row.sourceId)).size !== result.records.length) bad();
  for (const key of ['accountId', 'instrumentId', 'baseCurrencyId', 'quoteCurrencyId'] as const) if (new Set(result.records.map(row => row[key]).filter(value => value !== null)).size > 1) bad();
  result.records.forEach((row, index) => {
    const key = row.id !== null ? 'id' : row.matchId !== null ? 'matchId' : 'tradeId';
    if (row.row !== index || row.sourceId !== `coinstore:${result.credentialFingerprint}:${key}:${row[key]}` || (row.baseCurrencyId !== null && row.baseCurrencyId === row.quoteCurrencyId)) bad();
    try { const raw = JSON.parse(row.rawJson); for (const field of ['symbol', 'symbolCode']) if (raw[field] != null && raw[field].toLowerCase() !== result.scope.symbol) bad(); } catch { bad(); }
  });
});
export type CoinstoreSourceHistoryResult = z.infer<typeof coinstoreSourceHistoryResultSchema>;
export type CoinstoreSourceHistoryActionResult = { ok: true; result: CoinstoreSourceHistoryResult } | { ok: false; error: string };
export function coinstoreSourceHistoryJson(result: CoinstoreSourceHistoryResult): string { return JSON.stringify(coinstoreSourceHistoryResultSchema.parse(result), null, 2); }
export function coinstoreSourceHistoryCsv(input: CoinstoreSourceHistoryResult): string {
  const result = coinstoreSourceHistoryResultSchema.parse(input);
  const rows: unknown[][] = [['owner_id', result.ownerId], ['symbol', result.scope.symbol], ['symbol_attribution', result.source.responseSymbolScope], ['requested_at', result.requestedAt], ['fetched_at', result.fetchedAt], ['notice', COINSTORE_SOURCE_NOTICE], [],
    ['source_id', 'id', 'match_id', 'trade_id', 'order_id', 'match_time_raw', 'time_unit', 'side_raw', 'exec_qty_source', 'exec_amt_source', 'fee_source', 'fee_currency_id', 'fee_currency', 'source_json'],
    ...result.records.map(row => [row.sourceId, row.id, row.matchId, row.tradeId, row.orderId, row.matchTimeRaw, row.matchTimeUnit, row.sideRaw, row.execQty, row.execAmt, row.fee, row.feeCurrencyId, row.feeCurrency, JSON.stringify(row)]),
  ];
  const cell = (value: unknown) => { let text = String(value ?? ''); if (/^\s*[=+@\d.-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}

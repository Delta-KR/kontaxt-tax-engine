import { z } from 'zod';

export const HYPERLIQUID_VERSION = '2026-09-09.1';
export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
export const HYPERLIQUID_MAX_FILLS = 500;
export const HYPERLIQUID_NOTICE = '최근 1만 건 중 제공처 첫 페이지 최대 2,000건을 받아 현물 최대 500건을 표시해요. 이전 내역·다른 페이지·입출금·선물은 포함하지 않아요.';
const address = z.string().regex(/^0x[a-fA-F0-9]{40}$/).transform((v) => v.toLowerCase());
const text = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/);
const decimal = z.string().max(128).regex(/^-?\d+(?:\.\d+)?$/);
const nonnegative = decimal.refine((v) => !v.startsWith('-'));
const index = z.number().int().nonnegative().safe();
export const hyperliquidScopeSchema = z.object({ address, startDate: z.string().date(), endDate: z.string().date() }).strict();
export const hyperliquidRequestSchema = hyperliquidScopeSchema.extend({ ownerId: z.string().guid() }).strict();
export type HyperliquidRequest = z.infer<typeof hyperliquidRequestSchema>;
export function hyperliquidTimeRange(scope: z.infer<typeof hyperliquidScopeSchema>, now = Date.now()) {
  if (!hyperliquidScopeSchema.strip().safeParse(scope).success) return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  return Number.isSafeInteger(now) && startTime >= 0 && endTime >= startTime && endTime - startTime < 31 * 86_400_000 && endTime < now ? { startTime, endTime } : null;
}
export const hyperliquidTokenSchema = z.object({
  index, tokenId: z.string().regex(/^0x[a-fA-F0-9]{32}$/), name: text,
  weiDecimals: z.number().int().min(0).max(255), szDecimals: z.number().int().min(0).max(255),
}).strict();
const sourceSchema = z.object({ rawJson: z.string().max(32_768), jsonNumberPaths: z.array(z.string().max(1024)).max(256) }).strict();
export const hyperliquidFillSchema = sourceSchema.extend({
  sourceId: text, coin: text, pairIndex: index, base: hyperliquidTokenSchema, quote: hyperliquidTokenSchema,
  id: z.string().regex(/^\d{1,32}$/), orderId: z.string().regex(/^\d{1,32}$/), timestamp: index,
  transactionHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/), side: z.enum(['buy', 'sell']),
  price: nonnegative, amount: nonnegative, fee: decimal, feeToken: text,
  builderFee: nonnegative.nullable(), feeIncludesBuilderFee: z.literal(true),
  normalization: z.literal('source-fields-unverified'),
}).strict();
export const hyperliquidBalanceSchema = sourceSchema.extend({
  token: hyperliquidTokenSchema, total: nonnegative, hold: nonnegative,
}).strict();
export const hyperliquidResultSchema = z.object({
  schemaVersion: z.literal(1), ownerId: z.string().guid(), provider: z.literal('hyperliquid'),
  adapterVersion: z.literal(HYPERLIQUID_VERSION), scope: hyperliquidScopeSchema,
  requestedRange: z.object({ startTime: index, endTime: index }).strict(),
  fetchedAt: z.string().datetime(), fillsFetchedAt: z.string().datetime(), balancesFetchedAt: z.string().datetime(),
  records: z.array(hyperliquidFillSchema).max(HYPERLIQUID_MAX_FILLS),
  balances: z.array(hyperliquidBalanceSchema).max(500),
  recordsReceived: index.max(2000), nonSpotExcluded: index.max(2000), outsideRangeExcluded: index.max(2000),
  duplicateRows: index.max(2000), displayLimitExcluded: index.max(2000),
  coverage: z.literal('single-page-latest-10000-unverified'), balancesCoverage: z.literal('provider-reported-non-atomic'),
  ownership: z.literal('not-verified'), valuation: z.null(), taxImport: z.literal(false),
}).strict().superRefine((value, ctx) => {
  if (value.recordsReceived !== value.records.length + value.nonSpotExcluded + value.outsideRangeExcluded + value.duplicateRows + value.displayLimitExcluded)
    ctx.addIssue({ code: 'custom', message: 'Inconsistent source counts.' });
  const range = hyperliquidTimeRange(value.scope, Date.parse(value.fetchedAt));
  if (!range || range.startTime !== value.requestedRange.startTime || range.endTime !== value.requestedRange.endTime ||
    value.records.some((r) => r.timestamp < value.requestedRange.startTime || r.timestamp > value.requestedRange.endTime))
    ctx.addIssue({ code: 'custom', message: 'Inconsistent source range.' });
});
export type HyperliquidResult = z.infer<typeof hyperliquidResultSchema>;
export type HyperliquidActionResult = { ok: true; result: HyperliquidResult } | { ok: false; error: string };
export function hyperliquidJson(result: HyperliquidResult) { return JSON.stringify(hyperliquidResultSchema.parse(result), null, 2); }
function cell(value: unknown) { let s = String(value ?? ''); if (/^[\s]*[=+@-]/.test(s) || /^\d/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; }
export function hyperliquidCsv(result: HyperliquidResult) {
  const r = hyperliquidResultSchema.parse(result);
  const rows: unknown[][] = [
    ['provider', 'Hyperliquid'], ['address', r.scope.address], ['coverage', r.coverage], ['notice', HYPERLIQUID_NOTICE],
    ['tax_import', false], ['start_kst', r.scope.startDate], ['end_kst', r.scope.endDate],
    ['balances_scope', 'HyperCore account tokens; unified/portfolio-margin accounts may share collateral with perps'],
    ['balance_fetched_at', r.balancesFetchedAt], ['valuation', 'unavailable'],
    ['records_received', r.recordsReceived], ['non_spot_excluded', r.nonSpotExcluded], ['outside_range_excluded', r.outsideRangeExcluded],
    ['duplicates', r.duplicateRows], ['display_limit_excluded', r.displayLimitExcluded], [],
    ['source_id', 'timestamp_ms', 'pair_index', 'base_token_id', 'base', 'quote_token_id', 'quote', 'side', 'price', 'amount', 'fee_including_builder', 'fee_token', 'builder_fee_included', 'trade_id', 'order_id', 'hash', 'raw_json', 'json_number_paths'],
    ...r.records.map((f) => [f.sourceId, f.timestamp, f.pairIndex, f.base.tokenId, f.base.name, f.quote.tokenId, f.quote.name, f.side, f.price, f.amount, f.fee, f.feeToken, f.builderFee, f.id, f.orderId, f.transactionHash, f.rawJson, JSON.stringify(f.jsonNumberPaths)]), [],
    ['token_id', 'token_index', 'token', 'total', 'hold', 'raw_json', 'json_number_paths'],
    ...r.balances.map((b) => [b.token.tokenId, b.token.index, b.token.name, b.total, b.hold, b.rawJson, JSON.stringify(b.jsonNumberPaths)]),
  ];
  return '\uFEFF' + rows.map((row) => row.map(cell).join(',')).join('\r\n');
}

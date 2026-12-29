import { z } from 'zod';
import { binanceTimeRange } from './binance-input';

export const FUNDING_PAGE_SIZE = 1000;
export const FUNDING_SOURCE_URL = 'https://developers.binance.com/en/docs/catalog/core-trading-wallet/api/rest-api/capital';
export const fundingScopeSchema = z.object({
  coin: z.string().trim().toUpperCase().min(1).max(16).regex(/^[A-Z0-9]+$/),
  startDate: z.string().date(),
  endDate: z.string().date(),
}).strict();
export type FundingScope = z.infer<typeof fundingScopeSchema>;
export function fundingTimeRange(scope: FundingScope, now = Date.now()) {
  return binanceTimeRange({ ...scope, symbol: 'unused' }, now);
}
export type FundingKind = 'deposit' | 'withdrawal';

/** Selected provider fields, never a BUY/SELL transaction or a balance entry.
 * Decimal quantities retain their exact text. Null means absent, not zero.
 * Source IDs identify a connector account record, not ownership of an address.
 */
export interface FundingRecord {
  kind: FundingKind;
  sourceId: string;
  id: string;
  coin: string;
  amount: string | null;
  transactionFee: string | null;
  feeAsset: null;
  amountBasis: 'unverified';
  status: string | null;
  network: string | null;
  address: string | null;
  addressTag: string | null;
  sourceAddress: string | null;
  txId: string | null;
  transferType: string | null;
  walletType: string | null;
  withdrawOrderId: string | null;
  insertTime: string | null;
  applyTime: string | null;
  completeTime: string | null;
}
export interface FundingPage {
  kind: FundingKind;
  endpoint: '/sapi/v1/capital/deposit/hisrec' | '/sapi/v1/capital/withdraw/history';
  offset: 0;
  limit: 1000;
  status: 'page-returned' | 'limit-reached';
  records: FundingRecord[];
}
export interface FundingResult {
  ownerId: string;
  accountId: string;
  scope: FundingScope;
  requestedRange: { startTime: number; endTime: number };
  requestedAt: string;
  fetchedAt: string;
  source: 'Binance USER_DATA';
  connectorValidation: 'synthetic-only';
  coverageBasis: 'requested-first-pages';
  status: 'pages-returned' | 'partial';
  deposits: FundingPage;
  withdrawals: FundingPage;
}
export type FundingRequest = FundingScope & { ownerId: string; apiKey: string; apiSecret: string };
export type FundingActionResult = { ok: true; result: FundingResult } | { ok: false; error: string; retryAt?: number };

// One missing field never becomes a guessed quantity, chain, status or timestamp.
const text = z.string().max(512).refine((s) => !/[\u0000-\u001f\u007f]/.test(s));
const optionalText = text.nullish().transform((s) => s ?? null);
const decimal = z.string().max(256).regex(/^\d+(?:\.\d+)?$/).nullish().transform((s) => s ?? null);
const integer = z.union([z.number().int().nonnegative().safe().transform(String), z.string().max(32).regex(/^\d+$/)])
  .nullish().transform((s) => s ?? null);
const common = z.object({
  id: text.refine((s) => s.length > 0), coin: z.string().min(1).max(16).regex(/^[A-Z0-9]+$/),
  amount: decimal, status: integer, network: optionalText, address: optionalText,
  addressTag: optionalText, txId: optionalText, transferType: integer, walletType: integer,
});
const deposit = common.extend({ insertTime: integer, completeTime: integer, sourceAddress: optionalText });
const withdrawal = common.extend({ transactionFee: decimal, applyTime: optionalText,
  completeTime: optionalText, withdrawOrderId: optionalText });

// Validate the normalized response at both action and UI boundaries. Do not
// coerce, fill missing fields, or silently discard unsupported payload fields.
const normalizedInteger = z.string().max(32).regex(/^\d+$/).nullable();
const normalizedDecimal = z.string().max(256).regex(/^\d+(?:\.\d+)?$/).nullable();
const normalizedRecord = z.object({
  kind: z.enum(['deposit', 'withdrawal']), sourceId: z.string().min(1).max(1024),
  id: text.refine((value) => value.length > 0), coin: z.string().min(1).max(16).regex(/^[A-Z0-9]+$/),
  amount: normalizedDecimal, transactionFee: normalizedDecimal, feeAsset: z.null(),
  amountBasis: z.literal('unverified'), status: normalizedInteger,
  network: text.nullable(), address: text.nullable(), addressTag: text.nullable(),
  sourceAddress: text.nullable(), txId: text.nullable(), transferType: normalizedInteger,
  walletType: normalizedInteger, withdrawOrderId: text.nullable(), insertTime: normalizedInteger,
  applyTime: text.nullable(), completeTime: text.nullable(),
}).strict();
const normalizedPage = z.object({
  kind: z.enum(['deposit', 'withdrawal']),
  endpoint: z.enum(['/sapi/v1/capital/deposit/hisrec', '/sapi/v1/capital/withdraw/history']),
  offset: z.literal(0), limit: z.literal(1000), status: z.enum(['page-returned', 'limit-reached']),
  records: z.array(normalizedRecord).max(FUNDING_PAGE_SIZE),
}).strict();
export const fundingResultEnvelopeSchema = z.object({
  ownerId: z.string().guid(), accountId: z.string().regex(/^[a-f0-9]{64}$/), scope: fundingScopeSchema,
  requestedRange: z.object({ startTime: z.number().int().nonnegative().safe(), endTime: z.number().int().nonnegative().safe() }).strict(),
  requestedAt: z.string().datetime(), fetchedAt: z.string().datetime(),
  source: z.literal('Binance USER_DATA'), connectorValidation: z.literal('synthetic-only'),
  coverageBasis: z.literal('requested-first-pages'), status: z.enum(['pages-returned', 'partial']),
  deposits: normalizedPage, withdrawals: normalizedPage,
}).strict().superRefine((result, ctx) => {
  const invalid = (path: (string | number)[]) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: 'Inconsistent funding response' });
  if (result.requestedRange.startTime > result.requestedRange.endTime) invalid(['requestedRange']);
  for (const [key, kind, endpoint] of [
    ['deposits', 'deposit', '/sapi/v1/capital/deposit/hisrec'],
    ['withdrawals', 'withdrawal', '/sapi/v1/capital/withdraw/history'],
  ] as const) {
    const page = result[key];
    if (page.kind !== kind || page.endpoint !== endpoint) invalid([key]);
    if (page.status !== (page.records.length === FUNDING_PAGE_SIZE ? 'limit-reached' : 'page-returned')) invalid([key, 'status']);
    const ids = new Set<string>();
    page.records.forEach((record, index) => {
      if (record.kind !== kind || record.coin !== result.scope.coin || ids.has(record.id) || record.sourceId !== `binance:${result.accountId}:${kind}:${record.id}`) invalid([key, 'records', index]);
      if (kind === 'deposit' && (record.transactionFee !== null || record.applyTime !== null || record.withdrawOrderId !== null || (record.completeTime !== null && !/^\d+$/.test(record.completeTime)))) invalid([key, 'records', index]);
      if (kind === 'withdrawal' && (record.sourceAddress !== null || record.insertTime !== null)) invalid([key, 'records', index]);
      ids.add(record.id);
    });
  }
  const partial = result.deposits.status === 'limit-reached' || result.withdrawals.status === 'limit-reached';
  if (result.status !== (partial ? 'partial' : 'pages-returned')) invalid(['status']);
});

export function parseFundingPage(value: unknown, kind: FundingKind, accountId: string, coin: string): FundingPage | null {
  const parsed = z.array(kind === 'deposit' ? deposit : withdrawal).max(FUNDING_PAGE_SIZE).safeParse(value);
  if (!parsed.success) return null;
  const ids = new Set<string>();
  const records: FundingRecord[] = [];
  for (const item of parsed.data) {
    // Cross-coin rows or repeated native IDs make this response ambiguous.
    if (item.coin !== coin || ids.has(item.id)) return null;
    ids.add(item.id);
    records.push({
      kind, sourceId: `binance:${accountId}:${kind}:${item.id}`, id: item.id, coin: item.coin,
      amount: item.amount, status: item.status, network: item.network, address: item.address,
      addressTag: item.addressTag, txId: item.txId, transferType: item.transferType, walletType: item.walletType,
      transactionFee: 'transactionFee' in item ? item.transactionFee : null,
      sourceAddress: 'sourceAddress' in item ? item.sourceAddress : null,
      insertTime: 'insertTime' in item ? item.insertTime : null,
      applyTime: 'applyTime' in item ? item.applyTime : null,
      completeTime: item.completeTime,
      withdrawOrderId: 'withdrawOrderId' in item ? item.withdrawOrderId : null,
      feeAsset: null, amountBasis: 'unverified',
    });
  }
  return { kind, endpoint: kind === 'deposit' ? '/sapi/v1/capital/deposit/hisrec' : '/sapi/v1/capital/withdraw/history',
    offset: 0, limit: FUNDING_PAGE_SIZE, status: records.length === FUNDING_PAGE_SIZE ? 'limit-reached' : 'page-returned', records };
}

// Quoting CSV alone does not stop spreadsheet formula execution. A leading quote
// protects text cells beginning with formula characters; the UI discloses this.
function csvCell(value: string | number | null) {
  let s = value === null ? '' : String(value);
  if (/^\s*[=+@-]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}
const recordColumns = ['kind', 'sourceId', 'id', 'coin', 'amount', 'transactionFee', 'feeAsset', 'amountBasis', 'status',
  'network', 'address', 'addressTag', 'sourceAddress', 'txId', 'transferType', 'walletType', 'withdrawOrderId', 'insertTime', 'applyTime', 'completeTime'] as const;
export function fundingCsv(result: FundingResult): string {
  const meta = [
    ['source', result.source], ['source_url', FUNDING_SOURCE_URL], ['account_id', result.accountId],
    ['requested_at_utc', result.requestedAt], ['fetched_at_utc', result.fetchedAt],
    ['requested_start_epoch_ms', result.requestedRange.startTime], ['requested_end_epoch_ms', result.requestedRange.endTime],
    ['requested_coin', result.scope.coin], ['coverage', result.coverageBasis], ['result_status', result.status],
    ['deposit_page_status', result.deposits.status], ['withdrawal_page_status', result.withdrawals.status],
    ['page_limit_each', FUNDING_PAGE_SIZE], ['page_offset_each', 0], ['connector_validation', result.connectorValidation],
    ['connector_validation_notice', 'connector tested with synthetic responses; actual account reconciliation unverified; does not label returned records as synthetic'],
    ['null_encoding', 'nullFields lists absent fields; other empty cells are empty provider text; zero is 0'],
    ['time_notice', 'deposit numeric time: epoch ms; withdrawal text timezone: unverified'],
    ['quantity_notice', 'fee asset and amount debit/credit basis unverified; no fee adjustment'],
    ['scope_notice', 'requested server range only; not proof of all records or wallet ownership; no tax ledger import'],
    ['spreadsheet_notice', 'import all fields as text; formula-like text has a protective leading apostrophe'],
  ];
  const rows = [[...recordColumns, 'nullFields'].map(csvCell).join(','), ...[...result.deposits.records, ...result.withdrawals.records].map((row) =>
    [...recordColumns.map((key) => csvCell(row[key])), csvCell(recordColumns.filter((key) => row[key] === null).join('|'))].join(','))];
  // Metadata is in CSV rows before a blank separator, including empty results.
  return '\uFEFF' + [...meta.map((row) => row.map(csvCell).join(',')), '', ...rows].join('\r\n');
}

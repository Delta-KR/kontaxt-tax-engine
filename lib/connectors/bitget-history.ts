import { z } from 'zod';

export const BITGET_HISTORY_SOURCE_URL = 'https://www.bitget.com/docs/catalog/trading/order-management';
export const BITGET_HISTORY_PAGE_SIZE = 100;
export const BITGET_HISTORY_MAX_RECORDS = 1000;
export const BITGET_HISTORY_MAX_RESULT_BYTES = Math.floor(3.8 * 1024 * 1024);
export const BITGET_HISTORY_SOURCE_VERSION = 'bitget-uta-native-v1' as const;
export const BITGET_HISTORY_MAX_DAYS = 30;
export const BITGET_HISTORY_LOOKBACK_DAYS = 89;
const DAY_MS = 86_400_000;
const KST_MS = 9 * 3_600_000;

export const bitgetHistoryScopeSchema = z.object({ startDate: z.string().date(), endDate: z.string().date() }).strict();
export type BitgetHistoryScope = z.infer<typeof bitgetHistoryScopeSchema>;
export type BitgetHistoryRequest = BitgetHistoryScope & {
  ownerId: string; apiKey: string; apiSecret: string; passphrase: string;
};

/** Completed KST dates only. Two minutes after the selected end, with a one-day
 * margin inside the provider's rolling 90-day retention. These are product limits. */
export function bitgetHistoryTimeRange(scope: BitgetHistoryScope, now = Date.now()) {
  if (!bitgetHistoryScopeSchema.safeParse(scope).success || !Number.isSafeInteger(now)) return null;
  const today = Math.floor((now + KST_MS) / DAY_MS) * DAY_MS - KST_MS;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endExclusive = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY_MS;
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endExclusive) ||
    startTime < today - BITGET_HISTORY_LOOKBACK_DAYS * DAY_MS || endExclusive > today ||
    endExclusive <= startTime || endExclusive - startTime > BITGET_HISTORY_MAX_DAYS * DAY_MS ||
    endExclusive + 120_000 > now) return null;
  return { startTime, endTime: endExclusive - 1 };
}

export interface BitgetHistoryFee {
  feeCoin: string | null;
  fee: string | null;
  missingFields: string[];
  nullFields: string[];
}
/** Selected projection plus optional full source evidence for legacy compatibility. No inferred BUY/SELL, balance, fee currency,
 * borrowing status or tax treatment. Absent, explicit null and blank stay distinct. */
export interface BitgetHistoryRecord {
  sourceId: string;
  /** New reader rows always include both fields; old saved rows may omit them. */
  rawJson?: string;
  jsonNumberPaths?: string[];
  execId: string;
  category: 'SPOT';
  orderId: string | null;
  symbol: string | null;
  side: string | null;
  orderType: string | null;
  execPrice: string | null;
  execQty: string | null;
  execValue: string | null;
  createdTime: string | null;
  updatedTime: string | null;
  feeDetail: BitgetHistoryFee[] | null;
  missingFields: string[];
  nullFields: string[];
}
export interface BitgetHistoryMarketEvidence {
  symbol: string; category: 'SPOT'; baseCoin: string; quoteCoin: string;
  symbolType: string; isReality: string; isRwa?: string;
  rawJson: string; jsonNumberPaths: string[];
}
export type BitgetHistoryStopReason = 'empty-page' | 'cursor-unverified' | 'cursor-repeated' | 'limit-reached';
export interface BitgetHistoryResult {
  ownerId: string;
  accountId: string;
  scope: BitgetHistoryScope;
  requestedRange: { startTime: number; endTime: number };
  requestedAt: string;
  fetchedAt: string;
  source: 'Bitget UTA SPOT';
  /** Present on every newly fetched result, including an empty page. */
  sourceVersion?: typeof BITGET_HISTORY_SOURCE_VERSION;
  numberEncoding?: 'source-number-text-with-json-pointers';
  marketEvidenceStatus?: 'available' | 'unavailable';
  marketEvidence?: BitgetHistoryMarketEvidence[];
  status: 'pages-returned' | 'partial';
  coverageBasis: 'unverified';
  stopReason: BitgetHistoryStopReason;
  pagesRead: number;
  records: BitgetHistoryRecord[];
  connectorValidation: 'synthetic-only';
}
export type BitgetHistoryActionResult = { ok: true; result: BitgetHistoryResult; ledgerReceipt?: string } |
  { ok: false; error: string; retryAt?: number };

const text = z.string().max(256).refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
// Blank and signed decimal text are retained, without Number/abs/fee adjustment.
const decimal = z.string().max(256).regex(/^(?:[+-]?\d+(?:\.\d+)?)?$/);
const id = z.string().regex(/^\d{1,64}$/);
const optionalId = z.union([id, z.literal('')]).nullish();
const time = z.string().max(32).regex(/^\d*$/).nullish();
const feeSchema = z.object({ feeCoin: text.nullish(), fee: decimal.nullish() });
const recordSchema = z.object({
  execId: id, category: z.literal('SPOT'), orderId: optionalId,
  symbol: text.nullish(), side: text.nullish(), orderType: text.nullish(),
  execPrice: decimal.nullish(), execQty: decimal.nullish(), execValue: decimal.nullish(),
  createdTime: time, updatedTime: time, feeDetail: z.array(feeSchema).max(20).nullish(),
});
const selectedFields = ['orderId', 'symbol', 'side', 'orderType', 'execPrice', 'execQty', 'execValue',
  'createdTime', 'updatedTime', 'feeDetail'] as const;
function presence(value: object, fields: readonly string[]) {
  const row = value as Record<string, unknown>;
  return {
    missingFields: fields.filter((key) => row[key] === undefined),
    nullFields: fields.filter((key) => row[key] === null),
  };
}
export function parseBitgetHistoryPage(value: unknown, accountId: string): {
  records: BitgetHistoryRecord[]; cursor: string | null;
} | null {
  const page = z.object({ list: z.array(recordSchema).max(BITGET_HISTORY_PAGE_SIZE), cursor: z.unknown().optional() }).safeParse(value);
  if (!page.success) return null;
  const records = page.data.list.map((row): BitgetHistoryRecord => ({
    sourceId: `bitget:${accountId}:UTA:SPOT:${row.execId}`, execId: row.execId, category: row.category,
    orderId: row.orderId ?? null, symbol: row.symbol ?? null, side: row.side ?? null, orderType: row.orderType ?? null,
    execPrice: row.execPrice ?? null, execQty: row.execQty ?? null, execValue: row.execValue ?? null,
    createdTime: row.createdTime ?? null, updatedTime: row.updatedTime ?? null,
    feeDetail: row.feeDetail?.map((fee) => ({ feeCoin: fee.feeCoin ?? null, fee: fee.fee ?? null,
      ...presence(fee, ['feeCoin', 'fee']) })) ?? null,
    ...presence(row, selectedFields),
  }));
  // An undocumented terminal cursor is not evidence of complete history. Never
  // reflect an unvalidated cursor or place it in a subsequent signed URL.
  const cursor = id.safeParse(page.data.cursor);
  return { records, cursor: cursor.success ? cursor.data : null };
}

function protectedCsvText(value: string | number | null) {
  const s = value === null ? '' : String(value);
  return !!s && (/^\s*[=+@-]/.test(s) || /^[+-]?\d+(?:\.\d+)?$/.test(s));
}
function csvCell(value: string | number | null) {
  let s = value === null ? '' : String(value);
  // Preserve all values as text, including long IDs/decimals that spreadsheets
  // otherwise round even when CSV-quoted. Import-as-text recovers the raw values.
  if (protectedCsvText(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}
const columns = ['sourceId', 'execId', 'category', 'orderId', 'symbol', 'side', 'orderType', 'execPrice', 'execQty',
  'execValue', 'createdTime', 'updatedTime'] as const;
export function bitgetHistoryCsv(result: BitgetHistoryResult): string {
  const metadata = [
    ['source', result.source], ['source_url', BITGET_HISTORY_SOURCE_URL], ['account_id', result.accountId],
    ['requested_at_utc', result.requestedAt], ['fetched_at_utc', result.fetchedAt],
    ['requested_start_epoch_ms', String(result.requestedRange.startTime)], ['requested_end_epoch_ms', String(result.requestedRange.endTime)],
    ['requested_start_date_kst', result.scope.startDate], ['requested_end_date_kst', result.scope.endDate],
    ['category', 'SPOT'], ['coverage', result.coverageBasis], ['result_status', result.status],
    ['stop_reason', result.stopReason], ['pages_read', String(result.pagesRead)], ['page_limit', String(BITGET_HISTORY_PAGE_SIZE)],
    ['connector_validation', result.connectorValidation],
    ['source_version', result.sourceVersion ?? 'legacy-selected-fields'],
    ['number_encoding', result.numberEncoding ?? 'selected-source-text'],
    ['market_evidence_status', result.marketEvidenceStatus ?? 'unavailable'],
    ['market_evidence', JSON.stringify(result.marketEvidence ?? [])],
    ['raw_evidence_notice', 'rawJson preserves the full native row; jsonNumberPaths identifies native JSON numbers encoded as exact text'],
    ['connector_validation_notice', 'connector tested with synthetic responses; actual account reconciliation unverified; returned records are not labelled synthetic'],
    ['scope_notice', 'requested server range only; complete indexed history unverified; raw archive only, ledger changes require separate reviewed import'],
    ['quantity_notice', 'decimal text and all fee components retained without sign or discount adjustment; borrowing is not inferred'],
    ['null_encoding', 'missingFields=absent; nullFields=explicit null; blank string remains blank; feeDetail JSON preserves nested distinctions'],
    ['spreadsheet_notice', 'protectedFields identifies row cells prefixed with a protective apostrophe; remove one prefix only for those cells when importing as text'],
    ['metadata_protection_notice', 'third metadata column=protected when its value has one protective apostrophe'],
  ];
  const rows = [[...columns, 'feeDetail', 'missingFields', 'nullFields', 'protectedFields', 'rawJson', 'jsonNumberPaths'].map(csvCell).join(','), ...result.records.map((row) =>
    [...columns.map((key) => csvCell(row[key])), csvCell(row.feeDetail === null ? null : JSON.stringify(row.feeDetail)),
      csvCell(row.missingFields.join('|')), csvCell(row.nullFields.join('|')),
      csvCell(columns.filter((key) => protectedCsvText(row[key])).join('|')),
      csvCell(row.rawJson ?? null), csvCell(row.jsonNumberPaths === undefined ? null : JSON.stringify(row.jsonNumberPaths))].join(','))];
  return '\uFEFF' + [...metadata.map(([key, value]) => [csvCell(key), csvCell(value), csvCell(protectedCsvText(value) ? 'protected' : '')].join(',')), '', ...rows].join('\r\n');
}

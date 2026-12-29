import { z } from "zod";

export const KUCOIN_HISTORY_SOURCE_URL =
  "https://www.kucoin.com/docs-new/rest/spot-trading/orders/get-trade-history";
export const KUCOIN_HISTORY_ENDPOINT = "/api/v1/hf/fills";
export const KUCOIN_HISTORY_PAGE_SIZE = 100;
export const KUCOIN_HISTORY_MAX_RECORDS = 500;
export const KUCOIN_HISTORY_LOOKBACK_DAYS = 6;
export const KUCOIN_HISTORY_SOURCE_VERSION = "kucoin-classic-native-v1";
export const KUCOIN_HISTORY_MAX_RESULT_BYTES = Math.floor(3.8 * 1024 * 1024);
const DAY = 86_400_000;
const KST = 9 * 3_600_000;

export const kucoinSymbolSchema = z
  .string()
  .regex(/^[A-Z0-9]{1,24}-[A-Z0-9]{1,24}$/);
export const kucoinHistoryScopeSchema = z
  .object({
    symbol: kucoinSymbolSchema,
    startDate: z.string().date(),
    endDate: z.string().date(),
  })
  .strict();
export type KucoinHistoryScope = z.infer<typeof kucoinHistoryScopeSchema>;
export const kucoinHistoryRequestSchema = kucoinHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    apiKey: z
      .string()
      .min(16)
      .max(256)
      .regex(/^[A-Za-z0-9_-]+$/),
    apiSecret: z
      .string()
      .min(16)
      .max(256)
      .regex(/^[A-Za-z0-9_-]+$/),
    passphrase: z
      .string()
      .min(7)
      .max(128)
      .regex(/^[\x21-\x7e]+$/),
    apiVersion: z.enum(["2", "3"]),
  })
  .strict();
export type KucoinHistoryRequest = z.infer<typeof kucoinHistoryRequestSchema>;

/** Product window stays inside the endpoint's rolling seven-day retention.
 * A two-minute settling margin applies to the last completed KST date. */
export function kucoinHistoryTimeRange(
  scope: KucoinHistoryScope,
  now = Date.now(),
) {
  if (
    !kucoinHistoryScopeSchema.safeParse(scope).success ||
    !Number.isSafeInteger(now)
  )
    return null;
  const today = Math.floor((now + KST) / DAY) * DAY - KST;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endExclusive = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY;
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endExclusive) ||
    startTime < today - KUCOIN_HISTORY_LOOKBACK_DAYS * DAY ||
    endExclusive > today ||
    endExclusive <= startTime ||
    endExclusive + 120_000 > now
  )
    return null;
  return { startTime, endTime: endExclusive - 1 };
}

export const kucoinIntegerTextSchema = z.string().regex(/^[1-9]\d{0,63}$/);
const identifier = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const decimal = z
  .string()
  .max(256)
  .regex(/^(?:[+-]?\d+(?:\.\d+)?)?$/);
const text = z
  .string()
  .max(128)
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s));
export const kucoinHistoryRawSchema = z
  .object({
    id: kucoinIntegerTextSchema,
    tradeId: kucoinIntegerTextSchema,
    orderId: identifier,
    counterOrderId: identifier,
    symbol: kucoinSymbolSchema,
    side: z.enum(["buy", "sell"]),
    liquidity: z.enum(["maker", "taker"]),
    type: z.enum(["limit", "market"]),
    forceTaker: z.boolean(),
    price: decimal,
    size: decimal,
    funds: decimal,
    fee: decimal,
    feeRate: decimal,
    feeCurrency: text,
    stop: text,
    tradeType: z.literal("TRADE"),
    tax: decimal,
    taxRate: decimal,
    createdAt: z.string().regex(/^\d{13}$/),
  })
  .strict();
export type KucoinHistoryRaw = z.infer<typeof kucoinHistoryRawSchema>;
export const KUCOIN_NUMERIC_FIELDS = ["id", "tradeId", "createdAt"] as const;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const sourceEvidenceFields = {
  rawJson: z
    .string()
    .min(2)
    .max(65_536)
    .refine((value) => new TextEncoder().encode(value).byteLength <= 65_536),
  jsonNumberPaths: z
    .array(
      z
        .string()
        .min(1)
        .max(2048)
        .regex(/^(?:\/(?:[^~/]|~[01])*)+$/),
    )
    .max(2048)
    .refine((paths) => new Set(paths).size === paths.length),
};
export const kucoinHistoryMarketEvidenceSchema = z
  .object({
    symbol: kucoinSymbolSchema,
    baseCurrency: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    quoteCurrency: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    ...sourceEvidenceFields,
  })
  .strict();
export type KucoinHistoryMarketEvidence = z.infer<
  typeof kucoinHistoryMarketEvidenceSchema
>;
export const kucoinHistoryRecordSchema = z
  .object({
    sourceId: z.string().max(256),
    ...sourceEvidenceFields,
    raw: kucoinHistoryRawSchema,
    jsonNumberFields: z
      .array(z.enum(KUCOIN_NUMERIC_FIELDS))
      .max(3)
      .refine((fields) => new Set(fields).size === fields.length),
  })
  .strict();
export type KucoinHistoryRecord = z.infer<typeof kucoinHistoryRecordSchema>;

/** The evidence object before its cross-field checks, for schemas that extend it. */
export const kucoinHistoryResultObjectSchema = z
  .object({
    schemaVersion: z.literal(2),
    sourceVersion: z.literal(KUCOIN_HISTORY_SOURCE_VERSION),
    marketEvidenceStatus: z.enum(["available", "unavailable"]),
    marketEvidence: kucoinHistoryMarketEvidenceSchema.nullable(),
    ownerId: z.string().guid(),
    accountId: hash,
    scope: kucoinHistoryScopeSchema,
    requestedRange: z
      .object({
        startTime: z.number().int().safe(),
        endTime: z.number().int().safe(),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    source: z.literal("KuCoin Classic SPOT"),
    endpoint: z.literal(KUCOIN_HISTORY_ENDPOINT),
    accountMode: z.literal("CLASSIC"),
    accountRole: z.literal("main"),
    status: z.literal("empty-page-observed"),
    coverageBasis: z.literal("unverified"),
    pagesRead: z.number().int().min(1).max(16),
    records: z.array(kucoinHistoryRecordSchema).max(KUCOIN_HISTORY_MAX_RECORDS),
    numberEncoding: z.literal("exact-text-with-json-number-fields"),
    connectorValidation: z.literal("synthetic-only"),
  })
  .strict();
/** Complete bounded native rows plus a selected projection. Numeric tokens are
 * stored as exact text with JSON pointers; this is not the original HTTP body. */
export const kucoinHistoryResultSchema =
  kucoinHistoryResultObjectSchema.superRefine((value, ctx) => {
    const start = Date.parse(`${value.scope.startDate}T00:00:00+09:00`);
    const end = Date.parse(`${value.scope.endDate}T00:00:00+09:00`) + DAY - 1;
    if (
      start !== value.requestedRange.startTime ||
      end !== value.requestedRange.endTime ||
      end < start ||
      end - start >= KUCOIN_HISTORY_LOOKBACK_DAYS * DAY ||
      Date.parse(value.fetchedAt) < Date.parse(value.requestedAt)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid evidence scope",
      });
    }
    const requested = Date.parse(value.requestedAt),
      fetched = Date.parse(value.fetchedAt);
    if (
      !kucoinHistoryTimeRange(value.scope, requested) ||
      !kucoinHistoryTimeRange(value.scope, fetched) ||
      fetched - requested > 30_000 ||
      (value.marketEvidenceStatus === "available") !==
        (value.marketEvidence !== null) ||
      (value.marketEvidence &&
        value.marketEvidence.symbol !== value.scope.symbol)
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid source time or market evidence",
      });
    const identities = new Set<string>(),
      rowIds = new Set<string>();
    for (const record of value.records) {
      const row = record.raw;
      if (
        row.symbol !== value.scope.symbol ||
        Number(row.createdAt) < start ||
        Number(row.createdAt) > end ||
        record.sourceId !==
          kucoinHistorySourceId(value.accountId, row.symbol, row.tradeId) ||
        identities.has(record.sourceId) ||
        rowIds.has(row.id)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Invalid record identity or range",
        });
      }
      identities.add(record.sourceId);
      rowIds.add(row.id);
    }
  });
export type KucoinHistoryResult = z.infer<typeof kucoinHistoryResultSchema>;
export type KucoinHistoryActionResult =
  | { ok: true; result: KucoinHistoryResult; ledgerReceipt?: string }
  | { ok: false; error: string; retryAt?: number };
export function kucoinHistorySourceId(
  accountId: string,
  symbol: string,
  tradeId: string,
) {
  return `kucoin:${accountId}:CLASSIC:SPOT:${symbol}:${tradeId}`;
}

function protectedText(s: string) {
  return !!s && (/^\s*[=+@-]/.test(s) || /^[+-]?\d+(?:\.\d+)?$/.test(s));
}
function cell(value: unknown) {
  const s = String(value);
  return `"${(protectedText(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
}
const columns = Object.keys(
  kucoinHistoryRawSchema.shape,
) as (keyof KucoinHistoryRaw)[];
export function kucoinHistoryJson(result: KucoinHistoryResult): string {
  return JSON.stringify(kucoinHistoryResultSchema.parse(result), null, 2);
}
export function kucoinHistoryCsv(result: KucoinHistoryResult): string {
  const checked = kucoinHistoryResultSchema.parse(result);
  const metadata = [
    ["source", checked.source],
    ["source_url", KUCOIN_HISTORY_SOURCE_URL],
    ["endpoint", checked.endpoint],
    ["schema_version", String(checked.schemaVersion)],
    ["source_version", checked.sourceVersion],
    ["market_evidence_status", checked.marketEvidenceStatus],
    ["market_evidence", JSON.stringify(checked.marketEvidence)],
    ["account_id", checked.accountId],
    ["symbol", checked.scope.symbol],
    ["start_date_kst", checked.scope.startDate],
    ["end_date_kst", checked.scope.endDate],
    ["start_epoch_ms", String(checked.requestedRange.startTime)],
    ["end_epoch_ms", String(checked.requestedRange.endTime)],
    ["requested_at_utc", checked.requestedAt],
    ["fetched_at_utc", checked.fetchedAt],
    ["pagination", checked.status],
    ["pages_read", String(checked.pagesRead)],
    ["coverage", checked.coverageBasis],
    ["connector_validation", checked.connectorValidation],
    [
      "validation_notice",
      "Connector tested with mocked responses; real account reconciliation unverified. Returned rows are not labelled synthetic.",
    ],
    [
      "scope_notice",
      "Complete native rows and selected fields; an empty page does not certify complete account history. Ledger eligibility requires a separate review.",
    ],
    [
      "fee_notice",
      "feeCurrency is the fee calculation currency; actual KCS deduction is unverified. Fee and tax signs/text are unchanged.",
    ],
    ["number_encoding", checked.numberEncoding],
    [
      "spreadsheet_notice",
      "protectedFields identifies cells prefixed with one apostrophe. Remove only that prefix when importing as text. jsonNumberFields records selected JSON number tokens; jsonNumberPaths preserves all native number tokens.",
    ],
    [
      "metadata_protection",
      "Third metadata column marks a protected value with one apostrophe prefix.",
    ],
  ];
  const lines = metadata.map(([key, value]) =>
    [key, value, protectedText(value) ? "protected" : ""].map(cell).join(","),
  );
  lines.push(
    "",
    [
      "sourceId",
      ...columns,
      "jsonNumberFields",
      "protectedFields",
      "rawJson",
      "jsonNumberPaths",
    ]
      .map(cell)
      .join(","),
  );
  for (const record of checked.records) {
    lines.push(
      [
        record.sourceId,
        ...columns.map((key) => record.raw[key]),
        record.jsonNumberFields.join("|"),
        columns
          .filter((key) => protectedText(String(record.raw[key])))
          .join("|"),
        record.rawJson,
        JSON.stringify(record.jsonNumberPaths),
      ]
        .map(cell)
        .join(","),
    );
  }
  return "\uFEFF" + lines.join("\r\n");
}

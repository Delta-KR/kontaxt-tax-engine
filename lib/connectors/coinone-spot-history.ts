import { z } from "zod";

export const COINONE_SPOT_VERSION = "2026-09-22.1";
export const COINONE_SPOT_MAX_RECORDS = 100;
export const COINONE_SPOT_MAX_DAYS = 90;
export const COINONE_SPOT_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const COINONE_SPOT_MAX_RESPONSE_BYTES = 1024 * 1024;
export const COINONE_SPOT_PROVIDERS = {
  coinone: {
    name: "Coinone",
    credentials: ["apiKey", "secret"],
    maxDays: 90,
    retentionHours: null,
    allowCurrentDay: false,
    sourceUnit: "execution",
    timeBasis: "trade-executed",
    authEligibility:
      "Order-history read permission and provider IPv4 allowlist; UUID nonce and HMAC-SHA512 payload. Permissions and exchange-account ownership are not verified.",
    constraints: [
      "One first completed_orders page of at most 100 executions for one explicitly requested currency pair.",
      "The requested from_ts/to_ts interval is at most 90 days; this is an interval limit, not a documented historical-retention guarantee.",
      "No cursor is sent and no full-history completeness is claimed, including for empty or short pages.",
      "Execution timestamps use documented milliseconds. Source fee/currency remain absent when not supplied; gross cost is not returned by this endpoint.",
      "Completed orders do not identify whether assets were borrowed. Source evidence does not establish unborrowed funding or tax-import eligibility.",
    ],
    docs: ["https://docs.coinone.co.kr/reference/find-completed-orders"],
  },
} as const;
const provider = COINONE_SPOT_PROVIDERS.coinone;
const text = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const credential = z
  .string()
  .min(8)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/);
export const coinoneSpotHistoryScopeSchema = z
  .object({
    exchangeSlug: z.literal("coinone"),
    symbol: z
      .string()
      .regex(/^[A-Z0-9]{1,20}\/[A-Z0-9]{1,20}$/)
      .refine((v) => {
        const [base, quote] = v.split("/");
        return base !== quote;
      }),
    startDate: z.string().date(),
    endDate: z.string().date(),
  })
  .strict();
export const coinoneSpotHistoryRequestSchema = coinoneSpotHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z
      .object({
        apiKey: credential,
        secret: credential,
      })
      .strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict();
export type CoinoneSpotHistoryScope = z.infer<
  typeof coinoneSpotHistoryScopeSchema
>;
export type CoinoneSpotHistoryRequest = z.infer<
  typeof coinoneSpotHistoryRequestSchema
>;
const DAY = 86_400_000;
const validNow = (now: number) =>
  Number.isSafeInteger(now) && now > 0 && now < 8_640_000_000_000_000 - DAY;
export function coinoneSpotHistoryTimeRange(
  scope: CoinoneSpotHistoryScope,
  now = Date.now(),
) {
  if (
    !coinoneSpotHistoryScopeSchema.strip().safeParse(scope).success ||
    !validNow(now)
  )
    return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    startTime < 0 ||
    endTime < startTime ||
    endTime - startTime >= COINONE_SPOT_MAX_DAYS * DAY ||
    endTime >= now
  )
    return null;
  return { startTime, endTime };
}

const decimal = z
  .string()
  .max(256)
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/)
  .nullable();
export const coinoneSpotHistoryRecordSchema = z
  .object({
    row: z
      .number()
      .int()
      .min(0)
      .max(COINONE_SPOT_MAX_RECORDS - 1),
    id: text,
    orderId: text.nullable(),
    timestamp: z.number().int().safe().nonnegative(),
    symbol: text,
    side: z.enum(["buy", "sell"]).nullable(),
    price: decimal,
    amount: decimal,
    cost: z.null(),
    fees: z
      .array(z.object({ currency: text.nullable(), cost: decimal }).strict())
      .max(1),
    sourceUnit: z.literal("execution"),
    timeBasis: z.literal("trade-executed"),

    normalization: z.literal("source-fields-unverified"),
    rawJson: z.string().max(65_536),
    jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
    rawStatus: z.literal("source-row"),
  })
  .strict();
export type CoinoneSpotHistoryRecord = z.infer<
  typeof coinoneSpotHistoryRecordSchema
>;
export const coinoneSpotHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("coinone"),
    adapterId: z.literal("native:coinone"),
    adapterVersion: z.literal(COINONE_SPOT_VERSION),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: coinoneSpotHistoryScopeSchema,
    requestedRange: z
      .object({
        startTime: z.number().int().safe(),
        endTime: z.number().int().safe(),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    status: z.literal("single-page"),
    rangeStatus: z.literal("full-kst-days"),
    providerTimeFilter: z.literal("from-to-requested-unverified"),
    providerReceipt: z
      .object({
        endpoint: z.literal("/v2.1/order/completed_orders"),
        metadata: z
          .object({
            result: z.literal("success"),
            errorCode: z.literal("0"),
            requestedSize: z.literal(100),
            cursor: z.literal("not-requested"),
          })
          .strict(),
      })
      .strict(),
    sourceUnit: z.literal("execution"),
    timeBasis: z.literal("trade-executed"),
    coverage: z.literal("unverified"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    requestsMade: z.number().int().min(1).max(1),
    providerBytes: z
      .number()
      .int()
      .nonnegative()
      .max(COINONE_SPOT_MAX_RESPONSE_BYTES),
    constraints: z.array(z.string().max(256)).max(8),
    recordsReceived: z.number().int().min(0).max(COINONE_SPOT_MAX_RECORDS),
    recordsOutsideRange: z.number().int().min(0).max(COINONE_SPOT_MAX_RECORDS),
    pageLimitReached: z.boolean(),
    records: z
      .array(coinoneSpotHistoryRecordSchema)
      .max(COINONE_SPOT_MAX_RECORDS),
  })
  .strict()
  .superRefine((result, ctx) => {
    const range = coinoneSpotHistoryTimeRange(
      result.scope,
      Date.parse(result.requestedAt),
    );
    if (
      !range ||
      range.startTime !== result.requestedRange.startTime ||
      range.endTime !== result.requestedRange.endTime ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      JSON.stringify(result.constraints) !==
        JSON.stringify(provider.constraints) ||
      result.records.length + result.recordsOutsideRange !==
        result.recordsReceived ||
      new Set(result.records.map((row) => row.row)).size !==
        result.records.length ||
      result.records.some(
        (row) =>
          row.row >= result.recordsReceived ||
          row.symbol !== result.scope.symbol ||
          row.timestamp < range.startTime ||
          row.timestamp > range.endTime,
      ) ||
      result.pageLimitReached !== (result.recordsReceived === 100)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid evidence scope.",
      });
    }
  });
export type CoinoneSpotHistoryResult = z.infer<
  typeof coinoneSpotHistoryResultSchema
>;
export type CoinoneSpotHistoryActionResult =
  | { ok: true; result: CoinoneSpotHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function coinoneSpotHistoryJson(result: CoinoneSpotHistoryResult) {
  return JSON.stringify(coinoneSpotHistoryResultSchema.parse(result), null, 2);
}
function cell(value: unknown) {
  const raw =
    value == null
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  const prefix =
    /^\s*[=+@-]/.test(raw) || /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)
      ? "'"
      : "";
  return `"${(prefix + raw).replace(/"/g, '""')}"`;
}
export function coinoneSpotHistoryCsv(result: CoinoneSpotHistoryResult) {
  const checked = coinoneSpotHistoryResultSchema.parse(result);
  const columns = [
    "row",
    "id",
    "orderId",
    "timestamp",
    "symbol",
    "side",
    "price",
    "amount",
    "cost",
    "fees",
    "sourceUnit",
    "timeBasis",
    "rawJson",
    "jsonNumberPaths",
  ] as const;
  const rows: unknown[][] = [
    ["exchange", checked.exchangeSlug],
    ["symbol", checked.scope.symbol],
    ["start_date_kst", checked.scope.startDate],
    ["end_date_kst", checked.scope.endDate],
    ["source_unit", checked.sourceUnit],
    ["time_basis", checked.timeBasis],
    ["pagination", checked.status],
    ["coverage", checked.coverage],
    ["provider_time_filter", checked.providerTimeFilter],
    ["provider_receipt", checked.providerReceipt],
    ["tax_import", false],
    ["credential_fingerprint", checked.credentialFingerprint],
    ["constraints", checked.constraints],
    [
      "scope_notice",
      "First bounded source page with requested time filters; no complete-history or verified exchange-account claim.",
    ],
    [
      "spreadsheet_notice",
      "Numeric/formula cells have a leading apostrophe. Use JSON for exact programmatic import.",
    ],
    [],
    [...columns],
    ...checked.records.map((row) => columns.map((key) => row[key])),
  ];
  return "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
}

import { z } from "zod";

export const BITKUB_ORDER_VERSION = "2026-09-09.1";
export const BITKUB_ORDER_MAX_RECORDS = 60;
export const BITKUB_ORDER_MAX_DAYS = 31;
export const BITKUB_ORDER_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const BITKUB_ORDER_PROVIDERS = {
  bitkub: {
    name: "Bitkub",
    credentials: ["apiKey", "secret"],
    maxDays: 31,
    retentionHours: 90 * 24,
    allowCurrentDay: false,
    sourceUnit: "matched-order",
    timeBasis: "order-closed",
    authEligibility:
      "Authenticated API key; the history endpoint requires no trade, deposit or withdrawal permission flags.",
    constraints: [
      "Matched orders only, up to three keyset pages of 20 rows; selected full KST dates filter order-close times locally.",
      "Order history older than 90 days is archived; page-based pagination is deprecated.",
      "Buy amount is quote currency and sell amount is base currency. Normalized executed amount and cost remain null.",
      "Fee in THB and fee-payment credit stay separate; no net fee or execution rows are inferred.",
      "A provider page end does not establish full-account history, and intervening order changes may affect the pages.",
    ],
    docs: [
      "https://github.com/bitkub/bitkub-official-api-docs/blob/d65eafa53861283f219b80f4aacf40a668c89034/rest-v3.md",
      "https://github.com/bitkub/bitkub-official-api-docs/blob/d65eafa53861283f219b80f4aacf40a668c89034/README.md",
      "https://github.com/bitkub/bitkub-trading-mcp-official/blob/ecfdb9a930ec12dd50985c68456e915afae1de6f/src/secure-client.ts",
    ],
  },
} as const;
const provider = BITKUB_ORDER_PROVIDERS.bitkub;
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
export const bitkubOrderHistoryScopeSchema = z
  .object({
    exchangeSlug: z.literal("bitkub"),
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
export const bitkubOrderHistoryRequestSchema = bitkubOrderHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z.object({ apiKey: credential, secret: credential }).strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict();
export type BitkubOrderHistoryScope = z.infer<
  typeof bitkubOrderHistoryScopeSchema
>;
export type BitkubOrderHistoryRequest = z.infer<
  typeof bitkubOrderHistoryRequestSchema
>;
const DAY = 86_400_000;
const validNow = (now: number) =>
  Number.isSafeInteger(now) && now > 0 && now < 8_640_000_000_000_000 - DAY;
export function bitkubOrderHistoryTimeRange(
  scope: BitkubOrderHistoryScope,
  now = Date.now(),
) {
  if (
    !bitkubOrderHistoryScopeSchema.strip().safeParse(scope).success ||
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
    endTime - startTime >= BITKUB_ORDER_MAX_DAYS * DAY ||
    endTime >= now ||
    startTime < now - 90 * DAY
  )
    return null;
  return { startTime, endTime };
}
/** Earliest full KST date inside the rolling 90-day source-retention window. */
export function bitkubOrderHistoryEarliestStartDate(now = Date.now()) {
  if (!validNow(now)) return null;
  const cutoff = now - 90 * DAY;
  const midnight = Math.ceil((cutoff + 9 * 3_600_000) / DAY) * DAY;
  return new Date(midnight).toISOString().slice(0, 10);
}
const decimal = z
  .string()
  .max(256)
  .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,4})?$/)
  .nullable();
const recordSchema = z
  .object({
    row: z
      .number()
      .int()
      .min(0)
      .max(BITKUB_ORDER_MAX_RECORDS - 1),
    id: z.null(),
    orderId: text,
    timestamp: z.number().int().safe().nonnegative(),
    symbol: text,
    side: z.enum(["buy", "sell"]),
    price: decimal,
    amount: z.null(),
    cost: z.null(),
    fees: z
      .array(z.object({ currency: text.nullable(), cost: decimal }).strict())
      .max(1),
    sourceUnit: z.literal("matched-order"),
    timeBasis: z.literal("order-closed"),
    sourceTransactionId: text.nullable(),
    sourceAmount: decimal,
    sourceAmountUnit: z.enum(["quote", "base"]),
    sourceAmountCurrency: text,
    feeComponents: z
      .object({ feePaidThb: decimal, feePaymentCredit: decimal })
      .strict(),
    normalization: z.literal("source-fields-unverified"),
    rawJson: z.string().max(65_536),
    jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
    rawStatus: z.literal("source-row"),
  })
  .strict();
export type BitkubOrderHistoryRecord = z.infer<typeof recordSchema>;
export const bitkubOrderHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("bitkub"),
    adapterId: z.literal("native:bitkub"),
    adapterVersion: z.literal(BITKUB_ORDER_VERSION),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: bitkubOrderHistoryScopeSchema,
    requestedRange: z
      .object({
        startTime: z.number().int().safe(),
        endTime: z.number().int().safe(),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    status: z.literal("bounded-pages"),
    rangeStatus: z.literal("full-kst-days"),
    sourceUnit: z.literal("matched-order"),
    timeBasis: z.literal("order-closed"),
    coverage: z.literal("unverified"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    requestsMade: z.number().int().min(2).max(6),
    providerBytes: z
      .number()
      .int()
      .nonnegative()
      .max(2 * BITKUB_ORDER_MAX_RESULT_BYTES),
    constraints: z.array(z.string().max(256)).max(8),
    recordsReceived: z.number().int().min(0).max(BITKUB_ORDER_MAX_RECORDS),
    recordsOutsideRange: z.number().int().min(0).max(BITKUB_ORDER_MAX_RECORDS),
    pagesRead: z.number().int().min(1).max(3),
    providerHasMore: z.boolean(),
    stopReason: z.enum(["source-page-end", "page-limit"]),
    records: z.array(recordSchema).max(BITKUB_ORDER_MAX_RECORDS),
  })
  .strict()
  .superRefine((result, ctx) => {
    const range = bitkubOrderHistoryTimeRange(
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
          row.timestamp > range.endTime ||
          row.sourceAmountUnit !== (row.side === "buy" ? "quote" : "base") ||
          row.sourceAmountCurrency !==
            result.scope.symbol.split("/")[row.side === "buy" ? 1 : 0] ||
          row.fees.some(
            (f) =>
              f.currency !== "THB" || f.cost !== row.feeComponents.feePaidThb,
          ),
      ) ||
      result.requestsMade !== result.pagesRead * 2 ||
      result.recordsReceived > result.pagesRead * 20 ||
      (result.stopReason === "page-limit"
        ? result.pagesRead !== 3 || !result.providerHasMore
        : result.providerHasMore)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid evidence scope.",
      });
    }
  });
export type BitkubOrderHistoryResult = z.infer<
  typeof bitkubOrderHistoryResultSchema
>;
export type BitkubOrderHistoryActionResult =
  | { ok: true; result: BitkubOrderHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function bitkubOrderHistoryJson(result: BitkubOrderHistoryResult) {
  return JSON.stringify(bitkubOrderHistoryResultSchema.parse(result), null, 2);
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
export function bitkubOrderHistoryCsv(result: BitkubOrderHistoryResult) {
  const checked = bitkubOrderHistoryResultSchema.parse(result);
  const columns = [
    "row",
    "orderId",
    "sourceTransactionId",
    "timestamp",
    "symbol",
    "side",
    "price",
    "sourceAmount",
    "sourceAmountUnit",
    "sourceAmountCurrency",
    "feeComponents",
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
    ["tax_import", false],
    ["credential_fingerprint", checked.credentialFingerprint],
    ["constraints", checked.constraints],
    [
      "scope_notice",
      "Bounded source pages filtered locally; no complete-history or verified exchange-account claim.",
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

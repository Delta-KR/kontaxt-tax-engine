import { z } from "zod";

export const EXTENDED_DEX_SPOT_VERSION = "2026-09-09.1";
export const EXTENDED_DEX_SPOT_MAX_RECORDS = 100;
export const EXTENDED_DEX_SPOT_MAX_DAYS = 31;
export const EXTENDED_DEX_SPOT_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const EXTENDED_DEX_SPOT_PROVIDERS = {
  extended: {
    name: "Extended",
    category: "self-custodial-dex",
    credentials: ["apiKey"],
    credentialEncoding:
      "Read-only API key for one Extended sub-account; no Stark or wallet key",
    maxDays: 31,
    providerMaxDays: null,
    retentionHours: null,
    allowCurrentDay: false,
    sourceUnit: "execution",
    timeBasis: "trade-executed",
    authEligibility:
      "Existing Extended sub-account API key. Reads require no Stark signature or wallet secret.",
    constraints: [
      "Only a market identified as SPOT by the official public market endpoint is queried; perpetual and liquidation rows are rejected.",
      "One latest page of at most 100 executions; up to 31 completed KST days filter received records locally. No provider date filter or documented retention.",
      "Native market and asset codes are preserved. USD is not renamed USDC and BTCSPOT is not renamed BTC.",
      "Official examples use price/qty while the table uses averagePrice/filledQty. The received source field is identified; conflicting variants are rejected.",
      "Fee currency is undocumented and remains null. One API key covers one sub-account; no full-history or economic-validation claim.",
    ],
    docs: [
      "https://api.docs.extended.exchange/#authentication",
      "https://api.docs.extended.exchange/#spot-trading",
      "https://api.docs.extended.exchange/#get-markets",
      "https://api.docs.extended.exchange/#get-trades",
    ],
  },
} as const;
const provider = EXTENDED_DEX_SPOT_PROVIDERS.extended;
const text = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const credential = z
  .string()
  .min(8)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
export const extendedDexSpotHistoryScopeSchema = z
  .object({
    exchangeSlug: z.literal("extended"),
    nativeMarket: z.string().regex(/^[A-Z0-9][A-Z0-9-]{0,63}$/),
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
export const extendedDexSpotHistoryRequestSchema =
  extendedDexSpotHistoryScopeSchema
    .extend({
      ownerId: z.string().guid(),
      credentials: z
        .object({
          apiKey: credential,
        })
        .strict(),
      readOnlyConfirmation: z.literal(true),
    })
    .strict();
export type ExtendedDexSpotHistoryScope = z.infer<
  typeof extendedDexSpotHistoryScopeSchema
>;
export type ExtendedDexSpotHistoryRequest = z.infer<
  typeof extendedDexSpotHistoryRequestSchema
>;
const DAY = 86_400_000;
const validNow = (now: number) =>
  Number.isSafeInteger(now) && now > 0 && now < 8_640_000_000_000_000 - DAY;
export function extendedDexSpotHistoryTimeRange(
  scope: ExtendedDexSpotHistoryScope,
  now = Date.now(),
) {
  if (
    !extendedDexSpotHistoryScopeSchema.strip().safeParse(scope).success ||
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
    endTime - startTime >= EXTENDED_DEX_SPOT_MAX_DAYS * DAY ||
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
const recordSchema = z
  .object({
    row: z
      .number()
      .int()
      .min(0)
      .max(EXTENDED_DEX_SPOT_MAX_RECORDS - 1),
    id: text,
    orderId: text.nullable(),
    timestamp: z.number().int().safe().nonnegative(),
    symbol: text,
    side: z.enum(["buy", "sell"]).nullable(),
    price: decimal,
    amount: decimal,
    cost: decimal,
    fees: z
      .array(z.object({ currency: text.nullable(), cost: decimal }).strict())
      .max(1),
    sourceUnit: z.literal("execution"),
    timeBasis: z.literal("trade-executed"),

    sourceAccountId: text,
    priceSourceField: z.enum(["price", "averagePrice"]).nullable(),
    amountSourceField: z.enum(["qty", "filledQty"]).nullable(),
    normalization: z.literal("source-fields-unverified"),
    rawJson: z.string().max(65_536),
    jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
    rawStatus: z.literal("source-row"),
  })
  .strict();
export type ExtendedDexSpotHistoryRecord = z.infer<typeof recordSchema>;
export const extendedDexSpotHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("extended"),
    adapterId: z.literal("native:extended"),
    adapterVersion: z.literal(EXTENDED_DEX_SPOT_VERSION),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    category: z.literal("self-custodial-dex"),
    marketIdentity: z
      .object({
        nativeMarket: text,
        baseAsset: text,
        quoteAsset: text,
        type: z.literal("SPOT"),
        rawJson: z.string().max(65_536),
        jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
      })
      .strict(),
    sourceAccountId: text.nullable(),
    scope: extendedDexSpotHistoryScopeSchema,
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
    sourceUnit: z.literal("execution"),
    timeBasis: z.literal("trade-executed"),
    coverage: z.literal("unverified"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    requestsMade: z.literal(2),
    providerBytes: z
      .number()
      .int()
      .nonnegative()
      .max(2 * EXTENDED_DEX_SPOT_MAX_RESULT_BYTES),
    constraints: z.array(z.string().max(256)).max(8),
    recordsReceived: z.number().int().min(0).max(EXTENDED_DEX_SPOT_MAX_RECORDS),
    recordsOutsideRange: z
      .number()
      .int()
      .min(0)
      .max(EXTENDED_DEX_SPOT_MAX_RECORDS),
    pageLimitReached: z.boolean(),
    providerHasMore: z.boolean().nullable(),
    providerCursor: z.string().min(1).max(1024).nullable(),
    records: z.array(recordSchema).max(EXTENDED_DEX_SPOT_MAX_RECORDS),
  })
  .strict()
  .superRefine((result, ctx) => {
    const range = extendedDexSpotHistoryTimeRange(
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
      result.marketIdentity.nativeMarket !== result.scope.nativeMarket ||
      `${result.marketIdentity.baseAsset}/${result.marketIdentity.quoteAsset}` !==
        result.scope.symbol ||
      (result.recordsReceived > 0 && result.sourceAccountId === null) ||
      result.records.some(
        (row) => row.sourceAccountId !== result.sourceAccountId,
      ) ||
      (result.providerCursor !== null && result.providerHasMore !== true) ||
      (result.providerHasMore === true && result.providerCursor === null) ||
      result.pageLimitReached !== (result.recordsReceived === 100)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid evidence scope.",
      });
    }
  });
export type ExtendedDexSpotHistoryResult = z.infer<
  typeof extendedDexSpotHistoryResultSchema
>;
export type ExtendedDexSpotHistoryActionResult =
  | { ok: true; result: ExtendedDexSpotHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function extendedDexSpotHistoryJson(
  result: ExtendedDexSpotHistoryResult,
) {
  return JSON.stringify(
    extendedDexSpotHistoryResultSchema.parse(result),
    null,
    2,
  );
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
export function extendedDexSpotHistoryCsv(
  result: ExtendedDexSpotHistoryResult,
) {
  const checked = extendedDexSpotHistoryResultSchema.parse(result);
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
    "sourceAccountId",
    "priceSourceField",
    "amountSourceField",
    "rawJson",
    "jsonNumberPaths",
  ] as const;
  const rows: unknown[][] = [
    ["exchange", checked.exchangeSlug],
    ["symbol", checked.scope.symbol],
    ["native_market", checked.scope.nativeMarket],
    ["market_identity", checked.marketIdentity],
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

import { z } from "zod";

export const REVOLUTX_SPOT_VERSION = "2026-09-09.1";
export const REVOLUTX_SPOT_MAX_RECORDS = 100;
export const REVOLUTX_SPOT_MAX_DAYS = 30;
export const REVOLUTX_SPOT_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const REVOLUTX_SPOT_PROVIDERS = {
  revolutx: {
    name: "Revolut X",
    category: "centralized-exchange",
    credentials: ["apiKey", "apiPrivateKeyPem"],
    credentialEncoding:
      "API-specific Ed25519 PKCS8 PEM; no wallet key or raw seed",
    maxDays: 30,
    providerMaxDays: 30,
    retentionHours: null,
    allowCurrentDay: false,
    sourceUnit: "execution",
    timeBasis: "trade-executed",
    authEligibility:
      "Personal or business Revolut X account with a read-only API key and its API-specific Ed25519 signing key.",
    constraints: [
      "One page of at most 100 executions for one symbol; provider and local filters use at most 30 completed KST days.",
      "Retention is not documented; a cursor or a full page indicates possible omitted records. No complete-history claim.",
      "Fee and executed notional are absent from this response; both remain unknown and are never calculated from price and quantity.",
      "API Ed25519 PKCS8 PEM only. Wallet keys, seeds, trading, account changes and transfers are not used.",
      "One application rate-budget unit is reserved per requested day before the single provider request.",
    ],
    docs: [
      "https://developer.revolut.com/docs/api/revolut-x-crypto-exchange.yml",
      "https://developer.revolut.com/docs/api/revolut-x-crypto-exchange/operations/get-private-trades.md",
      "https://help.revolut.com/help/wealth/cryptocurrencies/crypto-exchange/api-trading/question-what-api-does-revolut-x-provide/",
    ],
  },
} as const;
const provider = REVOLUTX_SPOT_PROVIDERS.revolutx;
const text = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
export const revolutxSpotHistoryScopeSchema = z
  .object({
    exchangeSlug: z.literal("revolutx"),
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
export const revolutxSpotHistoryRequestSchema = revolutxSpotHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z
      .object({
        apiKey: z.string().regex(/^[A-Za-z0-9]{64}$/),
        apiPrivateKeyPem: z
          .string()
          .min(60)
          .max(2048)
          .regex(
            /^-----BEGIN[ ]PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PRIVATE KEY-----\r?\n?$/,
          ),
      })
      .strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict();
export type RevolutxSpotHistoryScope = z.infer<
  typeof revolutxSpotHistoryScopeSchema
>;
export type RevolutxSpotHistoryRequest = z.infer<
  typeof revolutxSpotHistoryRequestSchema
>;
const DAY = 86_400_000;
const validNow = (now: number) =>
  Number.isSafeInteger(now) && now > 0 && now < 8_640_000_000_000_000 - DAY;
export function revolutxSpotHistoryTimeRange(
  scope: RevolutxSpotHistoryScope,
  now = Date.now(),
) {
  if (
    !revolutxSpotHistoryScopeSchema.strip().safeParse(scope).success ||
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
    endTime - startTime >= REVOLUTX_SPOT_MAX_DAYS * DAY ||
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
      .max(REVOLUTX_SPOT_MAX_RECORDS - 1),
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

    normalization: z.literal("source-fields-unverified"),
    rawJson: z.string().max(65_536),
    jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
    rawStatus: z.literal("source-row"),
  })
  .strict();
export type RevolutxSpotHistoryRecord = z.infer<typeof recordSchema>;
export const revolutxSpotHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: z.literal("revolutx"),
    adapterId: z.literal("native:revolutx"),
    adapterVersion: z.literal(REVOLUTX_SPOT_VERSION),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: revolutxSpotHistoryScopeSchema,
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
    requestsMade: z.literal(1),
    requestBudgetUnits: z.number().int().min(1).max(30),
    providerBytes: z
      .number()
      .int()
      .nonnegative()
      .max(2 * REVOLUTX_SPOT_MAX_RESULT_BYTES),
    constraints: z.array(z.string().max(256)).max(8),
    recordsReceived: z.number().int().min(0).max(REVOLUTX_SPOT_MAX_RECORDS),
    recordsOutsideRange: z.number().int().min(0).max(REVOLUTX_SPOT_MAX_RECORDS),
    pageLimitReached: z.boolean(),
    providerHasMore: z.boolean().nullable(),
    providerCursor: z.string().min(1).max(1024).nullable(),
    records: z.array(recordSchema).max(REVOLUTX_SPOT_MAX_RECORDS),
  })
  .strict()
  .superRefine((result, ctx) => {
    const range = revolutxSpotHistoryTimeRange(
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
      (result.providerCursor !== null && result.providerHasMore !== true) ||
      (result.providerHasMore === true && result.providerCursor === null) ||
      result.requestBudgetUnits !==
        Math.ceil(
          (result.requestedRange.endTime -
            result.requestedRange.startTime +
            1) /
            86_400_000,
        ) ||
      result.pageLimitReached !== (result.recordsReceived === 100)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid evidence scope.",
      });
    }
  });
export type RevolutxSpotHistoryResult = z.infer<
  typeof revolutxSpotHistoryResultSchema
>;
export type RevolutxSpotHistoryActionResult =
  | { ok: true; result: RevolutxSpotHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function revolutxSpotHistoryJson(result: RevolutxSpotHistoryResult) {
  return JSON.stringify(revolutxSpotHistoryResultSchema.parse(result), null, 2);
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
export function revolutxSpotHistoryCsv(result: RevolutxSpotHistoryResult) {
  const checked = revolutxSpotHistoryResultSchema.parse(result);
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

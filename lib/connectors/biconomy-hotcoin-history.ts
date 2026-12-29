import { z } from "zod";

export const BICONOMY_HOTCOIN_VERSION = "2026-09-09.1";
export const BICONOMY_HOTCOIN_MAX_RECORDS = 100;
export const BICONOMY_HOTCOIN_MAX_DAYS = 31;
export const BICONOMY_HOTCOIN_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const BICONOMY_HOTCOIN_PROVIDERS = {
  biconomy: {
    name: "Biconomy.com",
    credentials: ["apiKey", "secret"],
    maxDays: 31,
    retentionDays: null,
    constraints: [
      "One V3 private fills page; historical retention and ordering unverified.",
      "Fee currency is not supplied by the documented response.",
    ],
    docs: [
      "https://github.com/BiconomyOfficial/APIDocs/blob/f08b6c688078edc9a2c4684d64346c1f02a4ef75/README.md#query-my-trades",
    ],
  },
  "hotcoin-global": {
    name: "Hotcoin",
    credentials: ["apiKey", "secret"],
    maxDays: 2,
    retentionDays: 61,
    constraints: [
      "One fills page; maximum two-day request within the documented 61-day retention.",
      "KST full days are conservatively checked against a rolling 61-day cutoff; upstream time boundaries are unverified.",
      "Response rows omit symbol and fee currency; market attribution follows the requested symbol only.",
    ],
    docs: [
      "https://hotcoinex.github.io/en/spot/trading.html",
      "https://hotcoinex.github.io/en/spot/introduction.html",
    ],
  },
} as const;
export type BiconomyHotcoinExchangeId = keyof typeof BICONOMY_HOTCOIN_PROVIDERS;
const exchange = z.enum(["biconomy", "hotcoin-global"]);
const text = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const credential = z
  .string()
  .min(8)
  .max(4096)
  .regex(/^[\x20-\x7e]+$/)
  .refine((v) => v.trim() === v);
export const biconomyHotcoinHistoryScopeSchema = z
  .object({
    exchangeSlug: exchange,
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
export const biconomyHotcoinHistoryRequestSchema =
  biconomyHotcoinHistoryScopeSchema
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
    .strict()
    .superRefine((input, ctx) => {
      const required: readonly string[] =
        BICONOMY_HOTCOIN_PROVIDERS[input.exchangeSlug].credentials;
      if (
        required.some(
          (key) => !input.credentials[key as keyof typeof input.credentials],
        ) ||
        Object.keys(input.credentials).some((key) => !required.includes(key))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Credential fields do not match the provider.",
        });
      }
    });
export type BiconomyHotcoinHistoryScope = z.infer<
  typeof biconomyHotcoinHistoryScopeSchema
>;
export type BiconomyHotcoinHistoryRequest = z.infer<
  typeof biconomyHotcoinHistoryRequestSchema
>;

export function biconomyHotcoinHistoryTimeRange(
  scope: BiconomyHotcoinHistoryScope,
  now = Date.now(),
) {
  if (
    !biconomyHotcoinHistoryScopeSchema.strip().safeParse(scope).success ||
    !Number.isSafeInteger(now)
  )
    return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const endTime =
    Date.parse(`${scope.endDate}T00:00:00+09:00`) + 86_400_000 - 1;
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    startTime < 0 ||
    endTime < startTime ||
    endTime - startTime >=
      BICONOMY_HOTCOIN_PROVIDERS[scope.exchangeSlug].maxDays * 86_400_000 ||
    endTime >= now
  )
    return null;
  const retention =
    BICONOMY_HOTCOIN_PROVIDERS[scope.exchangeSlug].retentionDays;
  if (retention !== null && startTime < now - retention * 86_400_000)
    return null;
  return { startTime, endTime };
}
/** Earliest complete KST day inside the conservative rolling retention bound. */
export function biconomyHotcoinHistoryEarliestStartDate(
  exchangeSlug: BiconomyHotcoinExchangeId,
  now = Date.now(),
) {
  if (!exchange.safeParse(exchangeSlug).success || !Number.isSafeInteger(now))
    return null;
  const days = BICONOMY_HOTCOIN_PROVIDERS[exchangeSlug].retentionDays;
  if (days === null) return null;
  const cutoff = now - days * 86_400_000;
  const start =
    Math.ceil((cutoff + 9 * 3_600_000) / 86_400_000) * 86_400_000 -
    9 * 3_600_000;
  return new Date(start + 9 * 3_600_000).toISOString().slice(0, 10);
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
      .max(BICONOMY_HOTCOIN_MAX_RECORDS - 1),
    id: text.nullable(),
    orderId: text.nullable(),
    timestamp: z.number().int().safe().nonnegative(),
    symbol: text,
    side: z.enum(["buy", "sell"]).nullable(),
    price: decimal,
    amount: decimal,
    cost: decimal,
    fees: z
      .array(z.object({ currency: text.nullable(), cost: decimal }).strict())
      .max(2),
    normalization: z.literal("source-fields-unverified"),
    rawJson: z.string().max(65_536),
    jsonNumberPaths: z.array(z.string().max(1024)).max(2048),
    rawStatus: z.literal("source-row"),
  })
  .strict();
export type BiconomyHotcoinHistoryRecord = z.infer<typeof recordSchema>;
export const biconomyHotcoinHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: exchange,
    adapterId: text,
    adapterVersion: z.literal(BICONOMY_HOTCOIN_VERSION),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: biconomyHotcoinHistoryScopeSchema,
    requestedRange: z
      .object({
        startTime: z.number().int().safe(),
        endTime: z.number().int().safe(),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    status: z.literal("single-page"),
    coverage: z.literal("unverified"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    requestsMade: z.literal(1),
    constraints: z.array(z.string().max(256)).max(5),
    recordsReceived: z.number().int().min(0).max(BICONOMY_HOTCOIN_MAX_RECORDS),
    recordsOutsideRange: z
      .number()
      .int()
      .min(0)
      .max(BICONOMY_HOTCOIN_MAX_RECORDS),
    records: z.array(recordSchema).max(BICONOMY_HOTCOIN_MAX_RECORDS),
  })
  .strict()
  .superRefine((result, ctx) => {
    const range = biconomyHotcoinHistoryTimeRange(
      result.scope,
      Date.parse(result.requestedAt),
    );
    if (
      !range ||
      range.startTime !== result.requestedRange.startTime ||
      range.endTime !== result.requestedRange.endTime ||
      result.scope.exchangeSlug !== result.exchangeSlug ||
      result.adapterId !== `native:${result.exchangeSlug}` ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      JSON.stringify(result.constraints) !==
        JSON.stringify(
          BICONOMY_HOTCOIN_PROVIDERS[result.exchangeSlug].constraints,
        ) ||
      result.records.length + result.recordsOutsideRange !==
        result.recordsReceived ||
      new Set(result.records.map((row) => row.row)).size !==
        result.records.length ||
      result.records.some(
        (row) =>
          row.symbol !== result.scope.symbol ||
          row.timestamp < range.startTime ||
          row.timestamp > range.endTime,
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid evidence scope.",
      });
    }
  });
export type BiconomyHotcoinHistoryResult = z.infer<
  typeof biconomyHotcoinHistoryResultSchema
>;
export type BiconomyHotcoinHistoryActionResult =
  | { ok: true; result: BiconomyHotcoinHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function biconomyHotcoinHistoryJson(
  result: BiconomyHotcoinHistoryResult,
) {
  return JSON.stringify(
    biconomyHotcoinHistoryResultSchema.parse(result),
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
export function biconomyHotcoinHistoryCsv(
  result: BiconomyHotcoinHistoryResult,
) {
  const checked = biconomyHotcoinHistoryResultSchema.parse(result);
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
    "rawJson",
    "jsonNumberPaths",
  ] as const;
  const rows: unknown[][] = [
    ["exchange", checked.exchangeSlug],
    ["symbol", checked.scope.symbol],
    ["start_date_kst", checked.scope.startDate],
    ["end_date_kst", checked.scope.endDate],
    ["pagination", checked.status],
    ["coverage", checked.coverage],
    ["tax_import", false],
    ["normalization", "source-fields-unverified"],
    ["credential_fingerprint", checked.credentialFingerprint],
    [
      "scope_notice",
      "One returned history page; no complete-history or verified exchange-account claim.",
    ],
    ["constraints", checked.constraints],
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

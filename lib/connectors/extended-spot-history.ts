import { z } from "zod";

export const EXTENDED_SPOT_VERSION = "2026-09-09.1";
export const EXTENDED_SPOT_MAX_RECORDS = 100;
export const EXTENDED_SPOT_MAX_DAYS = 31;
export const EXTENDED_SPOT_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const EXTENDED_SPOT_PROVIDERS = {
  blofin: {
    name: "BloFin",
    credentials: ["apiKey", "secret", "password"],
    constraints: [
      "One SPOT fills page; historical retention unverified.",
      "Fee currency markers remain unresolved.",
    ],
    docs: ["https://docs.blofin.com/spot.html"],
  },
  mgbx: {
    name: "MGBX",
    credentials: ["apiKey", "secret"],
    constraints: [
      "One fills page; no upstream time filter.",
      "Page ordering, retention and maximum size unverified.",
    ],
    docs: ["https://apidoc.mgbx.com/api/api/rest/"],
  },
  azbit: {
    name: "Azbit",
    credentials: ["apiKey", "secret"],
    constraints: [
      "One personal deals page; retention unverified.",
      "Unsettled commission is unknown, not zero.",
    ],
    docs: [
      "https://docs.azbit.com/docs/spot/deals/",
      "https://docs.azbit.com/docs/auth/",
    ],
  },
  orangex: {
    name: "OrangeX",
    credentials: ["apiKey", "secret"],
    constraints: [
      "One SPOT instrument page; retention unverified.",
      "OAuth token must grant trade:read without write scopes.",
      "Coupon fee semantics are unverified.",
    ],
    docs: ["https://openapi-docs.orangex.com/"],
  },
  echobit: {
    name: "Echobit",
    credentials: ["apiKey", "secret"],
    constraints: [
      "One fills page; ID cursor semantics and retention unverified.",
      "Spot API key required; fee field name differs across documentation examples.",
      "Quote consideration is not inferred from tradeAmount.",
    ],
    docs: [
      "https://echobit.gitbook.io/echobit-user-docs/en/http/exchange-spot.md",
      "https://echobit.gitbook.io/echobit-user-docs/en/http/authentication-and-rate-limits.md",
    ],
  },
  bitunix: {
    name: "Bitunix",
    credentials: ["apiKey", "secret"],
    constraints: [
      "One order page with at most five orders, followed by their fills.",
      "Order creation is not fill time; older and open partial orders may be missing.",
      "History retention, order-page ordering and fill-list completeness unverified.",
    ],
    docs: [
      "https://www.bitunix.com/api-docs/spots/en_us/order/",
      "https://www.bitunix.com/api-docs/spots/en_us/sign/",
    ],
  },
} as const;
export type ExtendedSpotExchangeId = keyof typeof EXTENDED_SPOT_PROVIDERS;
const exchange = z.enum([
  "blofin",
  "mgbx",
  "azbit",
  "orangex",
  "echobit",
  "bitunix",
]);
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
export const extendedSpotHistoryScopeSchema = z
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
export const extendedSpotHistoryRequestSchema = extendedSpotHistoryScopeSchema
  .extend({
    ownerId: z.string().guid(),
    credentials: z
      .object({
        apiKey: credential,
        secret: credential,
        password: credential.optional(),
      })
      .strict(),
    readOnlyConfirmation: z.literal(true),
  })
  .strict()
  .superRefine((input, ctx) => {
    const required: readonly string[] =
      EXTENDED_SPOT_PROVIDERS[input.exchangeSlug].credentials;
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
export type ExtendedSpotHistoryScope = z.infer<
  typeof extendedSpotHistoryScopeSchema
>;
export type ExtendedSpotHistoryRequest = z.infer<
  typeof extendedSpotHistoryRequestSchema
>;

export function extendedSpotHistoryTimeRange(
  scope: ExtendedSpotHistoryScope,
  now = Date.now(),
) {
  if (
    !extendedSpotHistoryScopeSchema.strip().safeParse(scope).success ||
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
    endTime - startTime >= EXTENDED_SPOT_MAX_DAYS * 86_400_000 ||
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
      .max(EXTENDED_SPOT_MAX_RECORDS - 1),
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
export type ExtendedSpotHistoryRecord = z.infer<typeof recordSchema>;
export const extendedSpotHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: exchange,
    adapterId: text,
    adapterVersion: z.literal(EXTENDED_SPOT_VERSION),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: extendedSpotHistoryScopeSchema,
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
    requestsMade: z.number().int().min(1).max(8),
    constraints: z.array(z.string().max(256)).max(5),
    recordsReceived: z.number().int().min(0).max(EXTENDED_SPOT_MAX_RECORDS),
    recordsOutsideRange: z.number().int().min(0).max(EXTENDED_SPOT_MAX_RECORDS),
    records: z.array(recordSchema).max(EXTENDED_SPOT_MAX_RECORDS),
  })
  .strict()
  .superRefine((result, ctx) => {
    const range = extendedSpotHistoryTimeRange(
      result.scope,
      Date.parse(result.requestedAt),
    );
    if (
      !range ||
      range.startTime !== result.requestedRange.startTime ||
      range.endTime !== result.requestedRange.endTime ||
      result.scope.exchangeSlug !== result.exchangeSlug ||
      result.adapterId !== `extended:${result.exchangeSlug}` ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      JSON.stringify(result.constraints) !==
        JSON.stringify(
          EXTENDED_SPOT_PROVIDERS[result.exchangeSlug].constraints,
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
export type ExtendedSpotHistoryResult = z.infer<
  typeof extendedSpotHistoryResultSchema
>;
export type ExtendedSpotHistoryActionResult =
  | { ok: true; result: ExtendedSpotHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function extendedSpotHistoryJson(result: ExtendedSpotHistoryResult) {
  return JSON.stringify(extendedSpotHistoryResultSchema.parse(result), null, 2);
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
export function extendedSpotHistoryCsv(result: ExtendedSpotHistoryResult) {
  const checked = extendedSpotHistoryResultSchema.parse(result);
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

import { z } from "zod";

export const LIMITED_SPOT_VERSION = "2026-09-09.1";
export const LIMITED_SPOT_MAX_RECORDS = 100;
export const LIMITED_SPOT_MAX_DAYS = 31;
export const LIMITED_SPOT_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const LIMITED_SPOT_PROVIDERS = {
  korbit: {
    name: "Korbit",
    credentials: ["apiKey", "secret"],
    maxDays: 2,
    retentionHours: 36,
    allowCurrentDay: true,
    authEligibility:
      "HMAC-SHA256 key with readOrders permission; Ed25519 keys are not supported. accountSeq defaults to the main account (1).",
    constraints: [
      "One recent fills page within 36 hours; data may lag several seconds.",
      "Today ends at request time; older start dates are rejected rather than clipped.",
      "Trade IDs are unique only within a market. accountSeq is preserved in scope and fingerprint.",
      "Optional fee fields stay unknown when absent; server clock must be within the signing window.",
    ],
    docs: [
      "https://docs.digitalx.miraeasset.com/llms/ko/rest_api/trading.md.html",
      "https://docs.digitalx.miraeasset.com/llms/en/llms-full.md.html",
    ],
  },
  indodax: {
    name: "Indodax",
    credentials: ["apiKey", "secret"],
    maxDays: 7,
    retentionHours: null,
    allowCurrentDay: false,
    authEligibility:
      "Dedicated TAPIv2 API key with Reading (View Only) access; legacy TAPI keys cannot be reused.",
    constraints: [
      "One TAPIv2 fills page, maximum seven-day query; historical retention is unverified.",
      "No documented ID cursor. Legacy tradeHistory was decommissioned on 2026-04-07.",
      "Commission combines fees and taxes; commission and asset remain only in rawJson, not classified as trading fees.",
    ],
    docs: [
      "https://github.com/btcid/indodax-official-api-docs/blob/master/INDODAX-TradeAPI-2.md",
      "https://github.com/btcid/indodax-official-api-docs/blob/master/Private-RestAPI.md",
    ],
  },
  koinbay: {
    name: "Koinbay",
    credentials: ["apiKey", "secret"],
    maxDays: 31,
    retentionHours: null,
    allowCurrentDay: false,
    authEligibility:
      "Spot API key for signed account reads; exact read-only permission label remains unverified.",
    constraints: [
      "One latest fills page using symbol and limit only; selected dates filter that page locally.",
      "Current reference has no time or ID cursor. Historical retention is unverified.",
      "Bid and ask IDs stay in rawJson; no single account order ID is inferred. Self-trades have no normalized side.",
    ],
    docs: [
      "https://docs.koinbay.com/api/spot-rest-api.md",
      "https://docs.koinbay.com/api/overview.md",
    ],
  },
} as const;
export type LimitedSpotExchangeId = keyof typeof LIMITED_SPOT_PROVIDERS;
const exchange = z.enum(["korbit", "indodax", "koinbay"]);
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
export const limitedSpotHistoryScopeSchema = z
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
    accountSeq: z
      .string()
      .regex(/^[1-9]\d{0,9}$/)
      .refine((v) => Number(v) <= 2147483647)
      .optional(),
  })
  .strict();
export const limitedSpotHistoryRequestSchema = limitedSpotHistoryScopeSchema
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
      LIMITED_SPOT_PROVIDERS[input.exchangeSlug].credentials;
    if (
      (input.exchangeSlug !== "korbit" && input.accountSeq !== undefined) ||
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
export type LimitedSpotHistoryScope = z.infer<
  typeof limitedSpotHistoryScopeSchema
>;
export type LimitedSpotHistoryRequest = z.infer<
  typeof limitedSpotHistoryRequestSchema
>;

const DAY = 86_400_000;
const HOUR = 3_600_000;
const kstDate = (time: number) =>
  new Date(time + 9 * HOUR).toISOString().slice(0, 10);
export function limitedSpotHistoryTimeRange(
  scope: LimitedSpotHistoryScope,
  now = Date.now(),
) {
  if (
    !limitedSpotHistoryScopeSchema.strip().safeParse(scope).success ||
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    now >= 8_640_000_000_000_000 - DAY
  )
    return null;
  if (scope.exchangeSlug !== "korbit" && scope.accountSeq !== undefined)
    return null;
  const startTime = Date.parse(`${scope.startDate}T00:00:00+09:00`);
  const selectedEnd = Date.parse(`${scope.endDate}T00:00:00+09:00`) + DAY - 1;
  const provider = LIMITED_SPOT_PROVIDERS[scope.exchangeSlug];
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(selectedEnd) ||
    startTime < 0 ||
    selectedEnd < startTime ||
    selectedEnd - startTime >= provider.maxDays * DAY ||
    scope.endDate > kstDate(now)
  )
    return null;
  const endTime = provider.allowCurrentDay
    ? Math.min(selectedEnd, now - 1)
    : selectedEnd;
  if (endTime < startTime || endTime >= now) return null;
  if (
    provider.retentionHours !== null &&
    startTime < now - provider.retentionHours * HOUR
  )
    return null;
  return { startTime, endTime };
}
/** Earliest KST midnight still inside the provider's rolling retention bound. */
export function limitedSpotHistoryEarliestStartDate(
  exchangeSlug: LimitedSpotExchangeId,
  now = Date.now(),
) {
  if (
    !exchange.safeParse(exchangeSlug).success ||
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    now >= 8_640_000_000_000_000 - DAY
  )
    return null;
  const hours = LIMITED_SPOT_PROVIDERS[exchangeSlug].retentionHours;
  if (hours === null) return null;
  const cutoff = now - hours * HOUR;
  const start = Math.ceil((cutoff + 9 * HOUR) / DAY) * DAY - 9 * HOUR;
  return kstDate(start);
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
      .max(LIMITED_SPOT_MAX_RECORDS - 1),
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
export type LimitedSpotHistoryRecord = z.infer<typeof recordSchema>;
export const limitedSpotHistoryResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    ownerId: z.string().guid(),
    exchangeSlug: exchange,
    adapterId: text,
    adapterVersion: z.literal(LIMITED_SPOT_VERSION),
    credentialFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    scope: limitedSpotHistoryScopeSchema,
    requestedRange: z
      .object({
        startTime: z.number().int().safe(),
        endTime: z.number().int().safe(),
      })
      .strict(),
    requestedAt: z.string().datetime(),
    fetchedAt: z.string().datetime(),
    status: z.literal("single-page"),
    rangeStatus: z.enum(["full-kst-days", "current-kst-day-partial"]),
    coverage: z.literal("unverified"),
    permissionVerification: z.literal("not-verified"),
    connectorValidation: z.literal("synthetic-only"),
    economicValidation: z.literal("unverified"),
    taxImport: z.literal(false),
    numberEncoding: z.literal("source-number-text-with-json-pointers"),
    requestsMade: z.number().int().min(1).max(2),
    constraints: z.array(z.string().max(256)).max(5),
    recordsReceived: z.number().int().min(0).max(LIMITED_SPOT_MAX_RECORDS),
    recordsOutsideRange: z.number().int().min(0).max(LIMITED_SPOT_MAX_RECORDS),
    records: z.array(recordSchema).max(LIMITED_SPOT_MAX_RECORDS),
  })
  .strict()
  .superRefine((result, ctx) => {
    const range = limitedSpotHistoryTimeRange(
      result.scope,
      Date.parse(result.requestedAt),
    );
    if (
      !range ||
      range.startTime !== result.requestedRange.startTime ||
      range.endTime !== result.requestedRange.endTime ||
      result.scope.exchangeSlug !== result.exchangeSlug ||
      (result.exchangeSlug === "korbit" && !result.scope.accountSeq) ||
      result.rangeStatus !==
        (result.requestedRange.endTime <
        Date.parse(`${result.scope.endDate}T00:00:00+09:00`) + DAY - 1
          ? "current-kst-day-partial"
          : "full-kst-days") ||
      result.adapterId !== `native:${result.exchangeSlug}` ||
      result.requestsMade !== (result.exchangeSlug === "koinbay" ? 2 : 1) ||
      Date.parse(result.fetchedAt) < Date.parse(result.requestedAt) ||
      JSON.stringify(result.constraints) !==
        JSON.stringify(
          LIMITED_SPOT_PROVIDERS[result.exchangeSlug].constraints,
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
export type LimitedSpotHistoryResult = z.infer<
  typeof limitedSpotHistoryResultSchema
>;
export type LimitedSpotHistoryActionResult =
  | { ok: true; result: LimitedSpotHistoryResult }
  | { ok: false; error: string; retryAt?: number };
export function limitedSpotHistoryJson(result: LimitedSpotHistoryResult) {
  return JSON.stringify(limitedSpotHistoryResultSchema.parse(result), null, 2);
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
export function limitedSpotHistoryCsv(result: LimitedSpotHistoryResult) {
  const checked = limitedSpotHistoryResultSchema.parse(result);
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
    ["account_seq", checked.scope.accountSeq ?? "not-applicable"],
    [
      "query_start_utc",
      new Date(checked.requestedRange.startTime).toISOString(),
    ],
    [
      "query_end_utc_inclusive",
      new Date(checked.requestedRange.endTime).toISOString(),
    ],
    ["range_status", checked.rangeStatus],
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
